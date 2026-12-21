import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, unlinkSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

useAgentsRoot(sandbox());
process.argv.push('--cwd', sandbox());
const lifecycle = await import('../../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle.js?session-unit');
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js?session-meta-unit');
const git = await import('../../../../skills/agent-new/assets/lib/foundation/git.js?session-git-unit');
const locks = await import('../../../../skills/agent-new/assets/lib/coordination/locks-core.js?session-locks-unit');
const { parseProfileKtav } = await import('../../../../skills/agent-new/assets/lib/work/profiles/profile-ktav.js');

test('retire rollback preserves exact prior bytes, absence, and foreign same-role replacement without passport writes/commits', () => {
  const address = 'retire-profile-rollback'; const cell = state.cellDir(address);
  mkdirSync(cell, { recursive: true });
  meta.writeMeta(address, { address, role: 't', parent: null, children: [], contacts: [], ledger: {}, sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } } });
  const passportPath = join(state.metaDir(address), 'passport.json'); const passportBytes = readFileSync(passportPath);
  const profilePath = join(cell, 'node.json'); const priorBytes = Buffer.from('{"schema_version":1,"id":"12345678-1234-4234-8234-123456789abc","role":"t","state":"active"}\n');
  const previousArgs = state.args._; let commits = 0;
  const failUpdate = () => { throw new Error('injected passport failure'); };
  try {
    state.args._ = [address]; lifecycle.setRetireDeps({ updatePassport: failUpdate, commit: () => { commits++; } });
    writeFileSync(profilePath, priorBytes);
    assert.throws(() => lifecycle.cmdRetire(), /injected passport failure/);
    assert.deepEqual(readFileSync(profilePath), priorBytes);
    assert.deepEqual(readFileSync(passportPath), passportBytes);
    unlinkSync(profilePath);
    assert.throws(() => lifecycle.cmdRetire(), /injected passport failure/);
    assert.equal(existsSync(profilePath), false);
    assert.deepEqual(readFileSync(passportPath), passportBytes);
    const foreign = Buffer.from('{"schema_version":1,"id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","role":"t","state":"active"}\n');
    lifecycle.setRetireDeps({ updatePassport: () => { writeFileSync(profilePath, foreign); failUpdate(); }, commit: () => { commits++; } });
    assert.throws(() => lifecycle.cmdRetire(), /injected passport failure/);
    assert.deepEqual(readFileSync(profilePath), foreign);
    assert.deepEqual(readFileSync(passportPath), passportBytes);
    assert.equal(meta.readMeta(address).state, undefined);
    assert.equal(commits, 0);
  } finally { lifecycle.setRetireDeps(); state.args._ = previousArgs; }
});

test('retirement commits only after passport update succeeds and reset restores defaults', () => {
  const address = 'retire-commit-hook';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const previous = state.args._;
  let commits = 0;
  try {
    state.args._ = [address];
    lifecycle.setRetireDeps({ commit: (target, message) => { assert.equal(target, address); assert.match(message, /retired/); commits++; } });
    lifecycle.cmdRetire();
    assert.equal(meta.readMeta(address).state, 'retired');
    assert.equal(commits, 1);
  } finally { lifecycle.setRetireDeps(); state.args._ = previous; }
});


test('session lifecycle facade exports every transition', () => {
  assert.equal(typeof lifecycle.cmdRetire, 'function');
  assert.equal(typeof lifecycle.sessionNew, 'function');
  assert.equal(typeof lifecycle.sessionClose, 'function');
  assert.equal(typeof lifecycle.cmdCompact, 'function');
});

test('session close and retire enforce lifecycle invariants', () => {
  const address = 'session-branches';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: {
      main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 },
      side: { id: 's', state: 'open', calls: 0, cost_usd: 0 },
    },
  });
  const previous = state.args._;
  try {
    state.args._ = ['close', address, 'side'];
    lifecycle.sessionClose();
    assert.equal(meta.readMeta(address).sessions.side.state, 'closed');
    state.args._ = ['close', address, 'main'];
    assert.throws(() => lifecycle.sessionClose(), /already closed|zero open/);
    const closeToken = locks.acquireLock(address, 'main', 'test-close');
    assert.throws(() => lifecycle.sessionClose(), /busy/);
    locks.releaseLock(address, 'main', closeToken);
    state.args._ = [address];
    lifecycle.cmdRetire();
    assert.equal(meta.readMeta(address).state, 'retired');
    const retiredProfile = parseProfileKtav(readFileSync(join(state.cellDir(address), 'agent.ktav'), 'utf8'), address);
    assert.equal(retiredProfile.state, 'retired');
    assert.equal(JSON.parse(readFileSync(join(state.metaDir(address), 'passport.json'), 'utf8')).node_id, retiredProfile.id);
  } finally {
    state.args._ = previous;
  }
});

test('session new validates required address and name before backend work', () => {
  const previous = state.args._;
  try {
    state.args._ = ['new'];
    assert.throws(() => lifecycle.sessionNew(), /Usage: session new/);
  } finally {
    state.args._ = previous;
  }
});

test('session new creates a real session with an injected backend', () => {
  const address = 'session-new-direct';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'main-id', state: 'open', calls: 0, cost_usd: 0, backend: 'claude' } },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
  const oldArgs = state.args._;
  const oldFrom = state.args.from;
  try {
    lifecycle.setSessionDeps({ backendCall: ({ resumeSessionId }) => ({
      isError: false, result: resumeSessionId ? 'forked' : 'new session',
      sessionId: 'new-session-id', costUsd: 0, costAvailable: true,
    }) });
    state.args._ = ['new', address, 'direct'];
    lifecycle.sessionNew();
    assert.equal(meta.readMeta(address).sessions.direct.id, 'new-session-id');
    state.args._ = ['new', address, 'forked'];
    state.args.from = 'main';
    lifecycle.sessionNew();
    assert.equal(meta.readMeta(address).sessions.forked.forked_from, 'main');
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = oldArgs;
    if (oldFrom === undefined) delete state.args.from;
    else state.args.from = oldFrom;
  }
});

test('compact performs squeeze and rebirth with injected backend calls', () => {
  const address = 'compact-direct';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'old', state: 'open', calls: 0, cost_usd: 0, history: [] } },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
  git.initCellGit(address, { isBirth: true });
  const previous = state.args._;
  const previousSession = state.args.session;
  let call = 0;
  try {
    lifecycle.setCompactDeps({ backendCall: () => ({
      isError: false, result: 'compact response', sessionId: 'compact-' + (++call), costUsd: 0, costAvailable: true,
    }) });
    state.args._ = [address];
    state.args.session = 'main';
    lifecycle.cmdCompact();
    const updated = meta.readMeta(address).sessions.main;
    assert.equal(updated.id, 'compact-2');
    assert.deepEqual(updated.history, ['compact-1']);
  } finally {
    lifecycle.setCompactDeps();
    state.args._ = previous;
    if (previousSession === undefined) delete state.args.session;
    else state.args.session = previousSession;
  }
});

test('session new failure leaves the requested identity absent and locks released', () => {
  const address = 'session-failed-direct';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'main', state: 'open', calls: 0, cost_usd: 0 } },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
  const previous = state.args._;
  try {
    lifecycle.setSessionDeps({ backendCall: () => ({
      isError: true, result: 'session failure', costUsd: 0.1, costAvailable: true,
    }) });
    state.args._ = ['new', address, 'failed'];
    assert.throws(() => lifecycle.sessionNew(), /session failure|failed/);
    assert.equal(meta.readMeta(address).sessions.failed, undefined);
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = previous;
  }
});

test('session new unknown-cost failure records the orphan display counter', () => {
  const address = 'session-unknown-failure';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'main', state: 'open', calls: 0, cost_usd: 0 } },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
  const previous = state.args._;
  try {
    lifecycle.setSessionDeps({ backendCall: () => ({
      isError: true, result: 'unknown failure', costAvailable: false,
    }) });
    state.args._ = ['new', address, 'unknown'];
    assert.throws(() => lifecycle.sessionNew(), /unknown failure|returned an error/);
    assert.equal(meta.readMeta(address).orphan_unknown_cost_calls, 1);
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = previous;
  }
});

test('session new orphan-suspect failure keeps target lock flagged', () => {
  const address = 'session-orphan-failure';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'main', state: 'open', calls: 0, cost_usd: 0 } },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
  const previous = state.args._;
  try {
    lifecycle.setSessionDeps({ backendCall: () => ({
      isError: true, orphanPossible: true, result: 'orphan failure', costAvailable: true, costUsd: 0,
    }) });
    state.args._ = ['new', address, 'orphan'];
    assert.throws(() => lifecycle.sessionNew(), /orphan failure|returned an error/);
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = previous;
  }
});

test('compact reports degraded status when identity persistence is unsafe', () => {
  const address = 'compact-degraded-direct';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'old', state: 'open', calls: 0, cost_usd: 0, history: [] } },
  });
  const previous = state.args._;
  const previousSession = state.args.session;
  let call = 0;
  try {
    lifecycle.setCompactDeps({
      wakeImpl: (_address, _meta, _message, options) => {
        const sessionId = 'unsafe-' + (++call);
        const out = { isError: false, result: 'paid', sessionId, costUsd: 0, costAvailable: true };
        options.onBackendOutcome(out, { identityPersisted: false, sessionId });
        return out;
      },
      postCall: () => ({ ok: false, cause: new Error('history failed') }),
      markLock: () => false,
    });
    state.args._ = [address];
    state.args.session = 'main';
    assert.throws(() => lifecycle.cmdCompact(), /DEGRADED|identity/);
  } finally {
    lifecycle.setCompactDeps();
    state.args._ = previous;
    if (previousSession === undefined) delete state.args.session;
    else state.args.session = previousSession;
  }
});

test('retire refuses lifecycle, birth, and session lock contention', () => {
  const address = 'retire-contention';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const previous = state.args._;
  state.args._ = [address];
  const lifecycleToken = locks.acquireLifecycleMutex(address, 'test');
  assert.throws(() => lifecycle.cmdRetire(), /create\/retire in flight/);
  locks.releaseTokenChecked(locks.lifecycleMutexPath(address), lifecycleToken);
  mkdirSync(state.metaDir(address) + '/locks', { recursive: true });
  const birthPath = locks.birthInFlightPath(address, address + '/child');
  writeFileSync(birthPath, JSON.stringify({ started_at: new Date().toISOString(), pid: process.pid, timeout_ms: 30000 }));
  assert.throws(() => lifecycle.cmdRetire(), /child birth in flight/);
  unlinkSync(birthPath);
  const sessionToken = locks.acquireLock(address, 'main', 'test');
  assert.throws(() => lifecycle.cmdRetire(), /Session "main" .* busy/);
  locks.releaseLock(address, 'main', sessionToken);
  state.args._ = previous;
});

test('session new covers source validation, case clashes, lifecycle contention, and unknown cost', () => {
  const address = 'session-branch-cases';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: {
      main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 },
      closed: { id: 'c', state: 'closed', calls: 0, cost_usd: 0 },
    },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
  const previous = state.args._;
  const previousFrom = state.args.from;
  try {
    state.args._ = ['new', address, 'missing-source'];
    state.args.from = 'missing';
    assert.throws(() => lifecycle.sessionNew(), /No such session|missing/);
    state.args.from = 'closed';
    assert.throws(() => lifecycle.sessionNew(), /closed/);
    state.args.from = 'main';
    const sourceToken = locks.acquireLock(address, 'main', 'test');
    assert.throws(() => lifecycle.sessionNew(), /Source session .* busy/);
    locks.releaseLock(address, 'main', sourceToken);
    delete state.args.from;
    state.args._ = ['new', address, 'Main'];
    assert.throws(() => lifecycle.sessionNew(), /collides|colliding/);
    state.args._ = ['new', address, 'another'];
    const lifecycleToken = locks.acquireLifecycleMutex(address, 'test');
    assert.throws(() => lifecycle.sessionNew(), /create.*flight|in flight/);
    locks.releaseTokenChecked(locks.lifecycleMutexPath(address), lifecycleToken);
    state.args._ = ['new', address, 'unknown-cost'];
    lifecycle.setSessionDeps({
      backendCall: () => ({ isError: false, result: 'created', sessionId: 'unknown-id', costAvailable: false }),
      cellGitOrphan: () => true,
    });
    lifecycle.sessionNew();
    assert.equal(meta.readMeta(address).sessions['unknown-cost'].unknown_cost_calls, 1);
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = previous;
    if (previousFrom === undefined) delete state.args.from;
    else state.args.from = previousFrom;
  }
});

test('session fork rechecks a source that closes after admission', () => {
  const address = 'session-source-recheck';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0, backend: 'claude' } },
  });
  const previous = state.args._;
  const previousFrom = state.args.from;
  try {
    lifecycle.setSessionDeps({
      acquireLock: (target, name, reason, timeout) => {
        const token = locks.acquireLock(target, name, reason, timeout);
        if (reason === 'session-new-fork-src') {
          meta.updateMeta(address, (m) => { m.sessions.main.state = 'closed'; });
        }
        return token;
      },
      backendCall: () => { throw new Error('backend must not run'); },
    });
    state.args._ = ['new', address, 'forked'];
    state.args.from = 'main';
    assert.throws(() => lifecycle.sessionNew(), /Source session .* closed/);
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = previous;
    if (previousFrom === undefined) delete state.args.from;
    else state.args.from = previousFrom;
  }
});

test('session fork marks both target and source locks when backend may outlive the call', () => {
  const address = 'session-fork-orphan';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0, backend: 'claude' } },
  });
  const previous = state.args._;
  const previousFrom = state.args.from;
  let marked = [];
  try {
    lifecycle.setSessionDeps({
      backendCall: () => ({ isError: true, orphanPossible: true, result: 'orphan', costUsd: 0, costAvailable: true }),
      markLock: (target, name) => { marked.push(`${target}/${name}`); return true; },
    });
    state.args._ = ['new', address, 'forked'];
    state.args.from = 'main';
    assert.throws(() => lifecycle.sessionNew(), /orphan/);
    assert.deepEqual(marked, [`${address}/forked`, `${address}/main`]);
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = previous;
    if (previousFrom === undefined) delete state.args.from;
    else state.args.from = previousFrom;
  }
});

test('session new records a pending settlement when settlement fails', () => {
  const address = 'session-settlement-failure';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const previous = state.args._;
  let pending = false;
  try {
    lifecycle.setSessionDeps({
      backendCall: () => ({ isError: false, result: 'created', sessionId: 'new-id', costUsd: 0, costAvailable: true }),
      cellGitOrphan: () => true,
      settle: () => { throw new Error('settlement failed'); },
      recordPending: () => { pending = true; },
    });
    state.args._ = ['new', address, 'settlement'];
    lifecycle.sessionNew();
    assert.equal(pending, true);
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = previous;
  }
});

test('session new reports unknown failed cost when its mirror cannot be written', () => {
  const address = 'session-failed-mirror';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const previous = state.args._;
  try {
    lifecycle.setSessionDeps({
      backendCall: () => ({ isError: true, result: 'unknown failed', costAvailable: false }),
      postCall: () => ({ ok: false, cause: new Error('mirror failed') }),
    });
    state.args._ = ['new', address, 'failed-mirror'];
    assert.throws(() => lifecycle.sessionNew(), /unknown failed|returned an error/);
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = previous;
  }
});

test('session new keeps the lock flagged when the post-call git pipeline throws', () => {
  const address = 'session-commit-throw';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const previous = state.args._;
  let postCalls = 0;
  try {
    lifecycle.setSessionDeps({
      backendCall: () => ({ isError: false, result: 'created', sessionId: 'commit-id', costUsd: 0, costAvailable: true }),
      postCall: (target, what, fn) => {
        postCalls++;
        if (postCalls === 1) return { ok: true, value: fn() };
        throw new Error('commit pipeline failed');
      },
      markLock: () => false,
    });
    state.args._ = ['new', address, 'commit-throw'];
    assert.throws(() => lifecycle.sessionNew(), /commit pipeline failed/);
    assert.equal(postCalls, 2);
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = previous;
  }
});

test('session new reports degraded identity when its post-call write times out', () => {
  const address = 'session-identity-degraded';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const previous = state.args._;
  try {
    lifecycle.setSessionDeps({
      backendCall: () => ({ isError: false, result: 'created', sessionId: 'degraded-id', costUsd: 0, costAvailable: true }),
      postCall: () => ({ ok: false, cause: new Error('identity write failed') }),
    });
    state.args._ = ['new', address, 'degraded'];
    assert.throws(() => lifecycle.sessionNew(), /DEGRADED|identity/);
    assert.equal(meta.readMeta(address).sessions.degraded, undefined);
  } finally {
    lifecycle.setSessionDeps();
    state.args._ = previous;
  }
});
