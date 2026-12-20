// Task #37 review fix: `session new --from` must never hand a backend-owned
// source session id to a different backend. Deterministic unit tests:
// - explicit `--backend` mismatch with the source's recorded backend refuses
//   before any backend call, and the source stays intact and usable;
// - no `--backend` selects the SOURCE's recorded backend (not the claude
//   default);
// - a source backend that changed (or vanished) under the source lock fails
//   closed before journal/budget/backend work.
import { mkdirSync } from 'node:fs';
import { test, after } from 'node:test';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

useAgentsRoot(sandbox());
process.argv.push('--cwd', sandbox());
const lifecycle = await import('../../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle.js?fork-backend-unit');
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js?fork-backend-meta');
const locks = await import('../../../../skills/agent-new/assets/lib/coordination/locks-core.js?fork-backend-locks');
// Plain URL (no query): state.js re-exports './state/registry.js' from the same
// query-free base URL the engine resolves, so this is the ONE registry instance
// sessionNew's resolveBackendModule consults. A query-suffixed import here would
// create a separate module instance and the stubs would never be seen.
const registry = await import('../../../../skills/agent-new/assets/lib/foundation/state/registry.js');
// Deterministic stub backends so resolveBackendModule admits the fork target
// names used below (discovery never runs in direct sessionNew unit tests).
// Registered globally, restored in the file-level after-hook.
const priorAlpha = registry.backendRegistry.alpha;
const priorBeta = registry.backendRegistry.beta;
registry.backendRegistry.alpha = { name: 'alpha', permissionModel: 'none', policyEnforced: ['agent_engine', 'agent_push'], call: () => { throw new Error('stub alpha must not be spawned'); } };
registry.backendRegistry.beta = { name: 'beta', permissionModel: 'none', policyEnforced: ['agent_engine', 'agent_push'], call: () => { throw new Error('stub beta must not be spawned'); } };
after(() => {
  if (priorAlpha === undefined) delete registry.backendRegistry.alpha; else registry.backendRegistry.alpha = priorAlpha;
  if (priorBeta === undefined) delete registry.backendRegistry.beta; else registry.backendRegistry.beta = priorBeta;
});

function writeAgent(address, sourceBackend) {
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'a-owned-id', state: 'open', calls: 0, cost_usd: 0, backend: sourceBackend } },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
}

function withArgs(address, name, from, backend, fn) {
  const prevArgs = state.args._;
  const prevFrom = state.args.from;
  const prevBackend = state.args.backend;
  try {
    state.args._ = ['new', address, name];
    if (from !== undefined) state.args.from = from; else delete state.args.from;
    if (backend !== undefined) state.args.backend = backend; else delete state.args.backend;
    fn();
  } finally {
    state.args._ = prevArgs;
    for (const [key, prev] of [['from', prevFrom], ['backend', prevBackend]]) {
      if (prev === undefined) delete state.args[key]; else state.args[key] = prev;
    }
  }
}

test('an A-owned source id is never sent to backend B: explicit --backend mismatch refuses pre-call and leaves main usable', () => {
  const address = 'fork-backend-mismatch';
  writeAgent(address, 'alpha');
  const calls = [];
  lifecycle.setSessionDeps({
    backendCall: (metaArg, message, opts) => { calls.push(opts.backendName); return { isError: false, result: 'ok', sessionId: 'new', costUsd: 0, costAvailable: true }; },
  });
  // Explicit mismatch: refused before ANY backend call or budget reservation.
  withArgs(address, 'beta-fork', 'main', 'beta', () => {
    lifecycle.setSessionDeps({ backendCall: () => { throw new Error('backend B must not run'); } });
    try {
      lifecycle.sessionNew();
      throw new Error('mismatch fork was not refused');
    } catch (e) {
      if (!/never passed to a different backend/.test(e.message)) throw e;
    }
  });
  assertNoBetaSession(address, 'beta-fork');
  assertNoBetaSession(address, calls);
  // Same-backend fork compatibility: the source is intact and usable on A.
  lifecycle.setSessionDeps({ backendCall: () => ({ isError: false, result: 'ok', sessionId: 'new', costUsd: 0, costAvailable: true }) });
  withArgs(address, 'alpha-fork', 'main', 'alpha', () => lifecycle.sessionNew());
  const sessions = meta.readMeta(address).sessions;
  if (sessions['alpha-fork'].id !== 'new') throw new Error('same-backend fork did not complete');
  if (sessions.main.state !== 'open' || sessions.main.id !== 'a-owned-id') throw new Error('refusal disturbed the source');
  lifecycle.setSessionDeps();
});

function assertNoBetaSession(address, marker) {
  const sessions = meta.readMeta(address).sessions;
  if (Array.isArray(marker)) {
    if (marker.length !== 0) throw new Error(`backend ran on refusal: ${marker}`);
    return;
  }
  if (sessions[marker] !== undefined) throw new Error('refused fork still recorded a session');
}

test('no --backend selects the source session\'s recorded backend, never the claude default', () => {
  const address = 'fork-backend-default';
  writeAgent(address, 'alpha');
  const seen = [];
  lifecycle.setSessionDeps({
    backendCall: (metaArg, message, opts) => {
      seen.push({ backendName: opts.backendName, resume: opts.resumeSessionId, fork: opts.fork });
      return { isError: false, result: 'ok', sessionId: 'new-id', costUsd: 0, costAvailable: true };
    },
  });
  withArgs(address, 'follows', 'main', undefined, () => lifecycle.sessionNew());
  const follow = meta.readMeta(address).sessions.follows;
  if (seen[0].backendName !== 'alpha') throw new Error(`expected source backend alpha, got ${seen[0].backendName}`);
  if (seen[0].resume !== 'a-owned-id' || seen[0].fork !== true) throw new Error('fork did not carry the source id');
  if (follow.backend !== 'alpha') throw new Error('new session did not record the source backend');
  lifecycle.setSessionDeps();
});

test('a source whose recorded backend changes under the source lock fails closed', () => {
  const address = 'fork-backend-recheck';
  writeAgent(address, 'alpha');
  lifecycle.setSessionDeps({
    acquireLock: (target, name, reason, timeout) => {
      const token = locks.acquireLock(target, name, reason, timeout);
      if (reason === 'session-new-fork-src') {
        meta.updateMeta(address, (m) => { m.sessions.main.backend = 'beta'; });
      }
      return token;
    },
    backendCall: () => { throw new Error('backend must not run'); },
  });
  withArgs(address, 'changed', 'main', undefined, () => {
    try {
      lifecycle.sessionNew();
      throw new Error('changed-backend fork was not refused');
    } catch (e) {
      if (!/never passed to a different backend/.test(e.message)) throw e;
    }
  });
  const sessions = meta.readMeta(address).sessions;
  if (sessions.changed !== undefined) throw new Error('refused fork recorded a session');
  if (sessions.main.state !== 'open') throw new Error('refusal disturbed the source');
  lifecycle.setSessionDeps();
});

test('a source with NO recorded backend refuses before any lock, journal or backend work', () => {
  const address = 'fork-backend-absent';
  writeAgent(address, undefined); // legacy passport: sessions.main.backend absent
  const locksTouched = [];
  lifecycle.setSessionDeps({
    acquireLock: (target, name, reason) => { locksTouched.push(reason); return locks.acquireLock(target, name, reason); },
    backendCall: () => { throw new Error('backend must not run'); },
  });
  withArgs(address, 'no-backend', 'main', undefined, () => {
    try {
      lifecycle.sessionNew();
      throw new Error('missing-backend fork was not refused');
    } catch (e) {
      if (!/has no recorded backend/.test(e.message)) throw e;
    }
  });
  if (locksTouched.length !== 0) throw new Error(`locks were taken on refusal: ${locksTouched}`);
  const sessions = meta.readMeta(address).sessions;
  if (sessions['no-backend'] !== undefined) throw new Error('refused fork recorded a session');
  if (sessions.main.state !== 'open' || sessions.main.id !== 'a-owned-id') throw new Error('refusal disturbed the source');
  lifecycle.setSessionDeps();
});

test('a source whose recorded backend vanishes under the source lock fails closed separately', () => {
  const address = 'fork-backend-vanish';
  writeAgent(address, 'alpha');
  lifecycle.setSessionDeps({
    acquireLock: (target, name, reason, timeout) => {
      const token = locks.acquireLock(target, name, reason, timeout);
      if (reason === 'session-new-fork-src') {
        meta.updateMeta(address, (m) => { delete m.sessions.main.backend; });
      }
      return token;
    },
    backendCall: () => { throw new Error('backend must not run'); },
  });
  withArgs(address, 'vanished', 'main', undefined, () => {
    try {
      lifecycle.sessionNew();
      throw new Error('vanished-backend fork was not refused');
    } catch (e) {
      if (!/no longer records a backend/.test(e.message)) throw e;
    }
  });
  const sessions = meta.readMeta(address).sessions;
  if (sessions.vanished !== undefined) throw new Error('refused fork recorded a session');
  if (sessions.main.state !== 'open') throw new Error('refusal disturbed the source');
  lifecycle.setSessionDeps();
});

test('a restored profile configured for beta refuses to fork an alpha-owned source before locks/budget/backend', () => {
  const address = 'fork-backend-restored';
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {}, model: 'm',
    restored_from_profile: true,
    local_activation: { backend: 'beta', model: 'm', depth_max: 1, fanout_max: 1, budget_usd: 0 },
    sessions: { main: { id: 'alpha-owned-id', state: 'open', calls: 0, cost_usd: 0, backend: 'alpha' } },
  });
  mkdirSync(state.cellDir(address), { recursive: true });
  const locksTouched = [];
  lifecycle.setSessionDeps({
    acquireLock: (target, name, reason) => { locksTouched.push(reason); return locks.acquireLock(target, name, reason); },
    backendCall: () => { throw new Error('backend must not run'); },
  });
  // NO explicit --backend: the effective fork target is the restored profile's
  // locally configured beta, the source id is alpha-owned — refused up front.
  withArgs(address, 'cross', 'main', undefined, () => {
    try {
      lifecycle.sessionNew();
      throw new Error('restored cross-backend fork was not refused');
    } catch (e) {
      if (!/never passed to a different backend/.test(e.message)) throw e;
      if (!/would run on "beta"/.test(e.message)) throw new Error(`wrong refusal message: ${e.message}`);
    }
  });
  if (locksTouched.length !== 0) throw new Error(`locks were taken on refusal: ${locksTouched}`);
  const sessions = meta.readMeta(address).sessions;
  if (sessions.cross !== undefined) throw new Error('refused fork recorded a session');
  if (sessions.main.state !== 'open' || sessions.main.id !== 'alpha-owned-id' || sessions.main.backend !== 'alpha') {
    throw new Error('refusal disturbed the source');
  }
  lifecycle.setSessionDeps();
});
