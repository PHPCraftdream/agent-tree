import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const birthSandbox = sandbox();
useAgentsRoot(birthSandbox);
process.argv.push('--cwd', birthSandbox);
const birth = await import('../../../../skills/agent-new/assets/lib/lifecycle/birth.js?birth-unit');
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js?birth-meta-unit');
const locks = await import('../../../../skills/agent-new/assets/lib/coordination/locks-core.js?birth-locks-unit');

test('birth facade exports cmdNew without eagerly calling a backend', () => {
  assert.equal(typeof birth.cmdNew, 'function');
});

test('birth admission validates usage, parents, limits, and backend names before billing', () => {
  const oldArgs = state.args._;
  const oldRole = state.args.role;
  const oldBackend = state.args.backend;
  const oldFrom = state.args.from;
  try {
    state.args._ = [];
    assert.throws(() => birth.cmdNew(), /Usage: new/);
    state.args._ = ['missing-parent/child'];
    assert.throws(() => birth.cmdNew(), /Parent .* does not exist/);
    meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null });
    const address = 'birth-parent';
    meta.writeMeta(address, {
      address, role: 'p', parent: null, children: [], contacts: [], limits: { depth_max: 0 },
      ledger: {}, sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
    });
    state.args._ = ['birth-parent/child'];
    state.args.role = 'child';
    assert.throws(() => birth.cmdNew(), /depth .* exceeds/);
    meta.writeMeta(address, { ...meta.readMeta(address), limits: { depth_max: 2 } });
    state.args.backend = 'missing';
    assert.throws(() => birth.cmdNew(), /backend|Backend/);
    delete state.args.backend;
    state.args._ = ['birth-parent/another'];
    state.args.from = 'missing';
    assert.throws(() => birth.cmdNew(), /Cannot fork/);
    delete state.args.from;
    meta.writeMeta(address, { ...meta.readMeta(address), state: 'retired' });
    assert.throws(() => birth.cmdNew(), /parent .* retired/i);
  } finally {
    state.args._ = oldArgs;
    state.args.role = oldRole;
    if (oldBackend === undefined) delete state.args.backend;
    else state.args.backend = oldBackend;
    if (oldFrom === undefined) delete state.args.from;
    else state.args.from = oldFrom;
  }
});

test('birth executes a complete root birth with an injected backend', () => {
  const address = 'birth-direct';
  const oldArgs = state.args._;
  const oldRole = state.args.role;
  const oldBackend = state.args.backend;
  try {
    state.args._ = [address];
    state.args.role = 'direct';
    state.args.backend = 'claude';
    birth.setBirthDeps({ backendCall: () => ({
      isError: false, result: 'born', sessionId: 'birth-session', costUsd: 0, costAvailable: true,
    }) });
    birth.cmdNew();
    assert.equal(meta.readMeta(address).sessions.main.id, 'birth-session');
    state.args._ = [address + '/child'];
    state.args.role = 'child';
    birth.cmdNew();
    assert.equal(meta.readMeta(address + '/child').sessions.main.id, 'birth-session');
    assert.throws(() => birth.cmdNew(), /already exists|being created/);
    meta.writeMeta(address, { ...meta.readMeta(address), limits: { fanout_max: 1 } });
    state.args._ = [address + '/second'];
    assert.throws(() => birth.cmdNew(), /fanout_max=1|already has/);
  } finally {
    birth.setBirthDeps();
    state.args._ = oldArgs;
    state.args.role = oldRole;
    if (oldBackend === undefined) delete state.args.backend;
    else state.args.backend = oldBackend;
  }
});

test('birth records an unknown-cost failed root call without creating a passport', () => {
  const oldArgs = state.args._;
  const oldRole = state.args.role;
  const oldBackend = state.args.backend;
  try {
    state.args._ = ['birth-failed'];
    state.args.role = 'failed';
    state.args.backend = 'claude';
    birth.setBirthDeps({ backendCall: () => ({
      isError: true, result: 'birth failure', costAvailable: false,
    }), settle: () => { throw new Error('settlement failed'); },
    postCall: (_address, _what, operation) => {
      operation();
      return { ok: false, cause: new Error('orphan mirror failed') };
    } });
    assert.throws(() => birth.cmdNew(), /birth failure|returned an error/);
    assert.equal(meta.readMeta('birth-failed'), null);
  } finally {
    birth.setBirthDeps();
    state.args._ = oldArgs;
    state.args.role = oldRole;
    if (oldBackend === undefined) delete state.args.backend;
    else state.args.backend = oldBackend;
  }
});

test('birth refuses live markers and reclaims stale markers before billing', () => {
  const parent = 'marker-parent';
  const child = parent + '/child';
  meta.writeMeta(parent, {
    address: parent, role: 'p', parent: null, children: [], contacts: [], limits: { fanout_max: 2 },
    ledger: {}, sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  mkdirSync(state.metaDir(parent) + '/locks', { recursive: true });
  const marker = locks.birthInFlightPath(parent, child);
  writeFileSync(marker, JSON.stringify({ started_at: new Date().toISOString(), pid: process.pid, timeout_ms: 30000 }));
  const oldArgs = state.args._;
  try {
    birth.setBirthDeps({ backendCall: () => ({ isError: false, result: 'born', sessionId: 'marker-session', costUsd: 0, costAvailable: true }) });
    state.args._ = [child];
    state.args.role = 'child';
    assert.throws(() => birth.cmdNew(), /already in flight/);
    writeFileSync(marker, JSON.stringify({ started_at: '2000-01-01T00:00:00.000Z', pid: 1, timeout_ms: 1 }));
    birth.cmdNew();
    assert.ok(meta.readMeta(child));
  } finally {
    birth.setBirthDeps();
    state.args._ = oldArgs;
  }
});

test('birth admission retries lifecycle contention and rechecks a retired parent', () => {
  const parent = 'birth-authoritative-parent';
  const child = `${parent}/child`;
  meta.writeMeta(parent, {
    address: parent, role: 'p', parent: null, children: [], contacts: [],
    ledger: {}, sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const oldArgs = state.args._;
  let attempts = 0;
  try {
    birth.setBirthDeps({
      acquire: (address, reason) => {
        attempts++;
        if (attempts === 1) throw new state.EngineDie('busy', 7);
        meta.writeMeta(parent, { ...meta.readMeta(parent), state: 'retired' });
        return locks.acquireLifecycleMutex(address, reason);
      },
      sleep: () => {},
      backendCall: () => { throw new Error('backend must not run'); },
    });
    state.args._ = [child];
    state.args.role = 'child';
    assert.throws(() => birth.cmdNew(), /parent .* retired/i);
    assert.equal(attempts, 2);
  } finally {
    birth.setBirthDeps();
    state.args._ = oldArgs;
  }
});

test('birth refuses a marker recreated by a concurrent writer', () => {
  const parent = 'birth-marker-race';
  const child = `${parent}/child`;
  meta.writeMeta(parent, {
    address: parent, role: 'p', parent: null, children: [], contacts: [],
    ledger: {}, sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  mkdirSync(state.metaDir(parent) + '/locks', { recursive: true });
  const marker = locks.birthInFlightPath(parent, child);
  writeFileSync(marker, '{broken');
  let writes = 0;
  try {
    birth.setBirthDeps({
      write: () => {
        writes++;
        const error = new Error('exists');
        error.code = 'EEXIST';
        throw error;
      },
    });
    state.args._ = [child];
    state.args.role = 'child';
    assert.throws(() => birth.cmdNew(), /already in flight/);
    assert.equal(writes, 2);
  } finally {
    birth.setBirthDeps();
  }
});

test('birth propagates a marker recreation write failure', () => {
  const parent = 'birth-marker-write-failure';
  const child = `${parent}/child`;
  meta.writeMeta(parent, {
    address: parent, role: 'p', parent: null, children: [], contacts: [],
    ledger: {}, sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } },
  });
  mkdirSync(state.metaDir(parent) + '/locks', { recursive: true });
  writeFileSync(locks.birthInFlightPath(parent, child), '{broken');
  let writes = 0;
  try {
    birth.setBirthDeps({
      write: () => {
        writes++;
        if (writes === 1) {
          const exists = new Error('exists');
          exists.code = 'EEXIST';
          throw exists;
        }
        throw new Error('marker disk failure');
      },
    });
    state.args._ = [child];
    state.args.role = 'child';
    assert.throws(() => birth.cmdNew(), /marker disk failure/);
  } finally {
    birth.setBirthDeps();
  }
});

test('birth forks an existing blank source and tolerates parent mirror degradation', () => {
  const source = 'birth-fork-source';
  const destination = `${source}/forked`;
  meta.writeMeta(source, {
    address: source, role: 'source', parent: null, children: [], contacts: [],
    ledger: {}, sessions: { main: { id: 'source-id', state: 'open', calls: 0, cost_usd: 0 } },
  });
  const oldArgs = state.args._;
  const oldFrom = state.args.from;
  try {
    birth.setBirthDeps({
      backendCall: () => ({ isError: false, result: 'forked', sessionId: 'fork-id', costUsd: 0, costAvailable: true }),
      postCall: () => ({ ok: false, cause: new Error('parent mirror failed') }),
    });
    state.args._ = [destination];
    state.args.role = 'fork';
    state.args.from = source;
    birth.cmdNew();
    assert.equal(meta.readMeta(destination).born_from, `fork:${source}`);
    assert.deepEqual(meta.readMeta(source).children, []);
  } finally {
    birth.setBirthDeps();
    state.args._ = oldArgs;
    if (oldFrom === undefined) delete state.args.from;
    else state.args.from = oldFrom;
  }
});
