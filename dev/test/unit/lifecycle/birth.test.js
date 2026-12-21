import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

test('birth with --policy: the override is stored, handed to the birth call, and a bad key dies before billing', async () => {
  const address = 'birth-policy';
  const format = await import('../../../../skills/agent-new/assets/lib/coordination/format.js');
  const oldArgv = process.argv;
  const oldArgs = { _: state.args._, role: state.args.role, backend: state.args.backend };
  const seen = [];
  try {
    meta.writeConfig({ ...meta.readConfig(), format_version: format.ENGINE_FORMAT_VERSION }); // a policy needs the engine's format
    birth.setBirthDeps({ backendCall: (_meta, _message, opts) => {
      seen.push(opts.policy);
      return { isError: false, result: 'born', sessionId: 'policy-session', costUsd: 0, costAvailable: true };
    } });
    state.args._ = [address];
    state.args.role = 'policy';
    state.args.backend = 'claude';
    process.argv = [...oldArgv, '--policy', 'agent_engine=allow', '--policy', 'initiative=free'];
    birth.cmdNew();
    assert.deepEqual(seen[0], { agent_engine: 'allow', agent_push: 'deny', initiative: 'free' });
    assert.deepEqual(meta.readMeta(address).policy, { agent_engine: 'allow', initiative: 'free' });
    process.argv = [...oldArgv, '--policy', 'bogus=allow'];
    state.args._ = [address + '/bad'];
    assert.throws(() => birth.cmdNew(), (e) => e instanceof state.EngineDie && e.code === 1 && /Unknown policy key "bogus"/.test(e.message));
    assert.equal(seen.length, 1, 'the refused birth never reached the backend');
    assert.equal(meta.readMeta(address + '/bad'), null);
  } finally {
    birth.setBirthDeps();
    process.argv = oldArgv;
    state.args._ = oldArgs._;
    state.args.role = oldArgs.role;
    if (oldArgs.backend === undefined) delete state.args.backend;
    else state.args.backend = oldArgs.backend;
  }
});

test('new birth refuses preexisting portable profiles without changing bytes', () => {
  const oldArgs = state.args._;
  const oldRole = state.args.role;
  const oldBackend = state.args.backend;
  try {
    for (const [profileState, profileRole] of [['active', 'same-role'], ['retired', 'same-role'], ['active', 'another-node']]) {
      const address = `birth-existing-profile-${profileState}-${profileRole.replace(/[^a-z]+/g, '-')}`;
      const path = join(state.cellDir(address), 'node.json');
      mkdirSync(state.cellDir(address), { recursive: true });
      const priorBytes = Buffer.from(`${JSON.stringify({ schema_version: 1, id: '12345678-1234-4234-8234-123456789abc', role: profileRole, state: profileState })}\n`);
      writeFileSync(path, priorBytes);
      state.args._ = [address];
      state.args.role = 'same-role';
      state.args.backend = 'claude';
      let calls = 0;
      birth.setBirthDeps({ backendCall: () => { calls++; return { isError: false, result: 'born', sessionId: 'unexpected', costUsd: 0, costAvailable: true }; } });
      assert.throws(() => birth.cmdNew(), /node\.json already exists/);
      assert.equal(calls, 0);
      assert.deepEqual(readFileSync(path), priorBytes);
      assert.equal(meta.readMeta(address), null);
    }
    const ktavAddress = 'birth-existing-profile-ktav';
    const ktavCell = state.cellDir(ktavAddress);
    mkdirSync(ktavCell, { recursive: true });
    const ktavBytes = Buffer.from('schema_version: 1\nid: 12345678-1234-4234-8234-123456789abc\nrole: same-role\nstate: active\n');
    writeFileSync(join(ktavCell, 'agent.ktav'), ktavBytes);
    state.args._ = [ktavAddress];
    state.args.role = 'same-role';
    state.args.backend = 'claude';
    let ktavCalls = 0;
    birth.setBirthDeps({ backendCall: () => { ktavCalls++; return { isError: false, result: 'born', sessionId: 'unexpected', costUsd: 0, costAvailable: true }; } });
    assert.throws(() => birth.cmdNew(), /agent\.ktav already exists/);
    assert.equal(ktavCalls, 0);
    assert.deepEqual(readFileSync(join(ktavCell, 'agent.ktav')), ktavBytes);
    assert.equal(meta.readMeta(ktavAddress), null);
    const unknownAddress = 'birth-existing-profile-unknown';
    const unknownPath = join(state.cellDir(unknownAddress), 'node.json');
    mkdirSync(state.cellDir(unknownAddress), { recursive: true });
    const unknownBytes = Buffer.from('{"schema_version":999,"owner":"unknown"}\n');
    writeFileSync(unknownPath, unknownBytes);
    state.args._ = [unknownAddress];
    state.args.role = 'same-role';
    let unknownCalls = 0;
    birth.setBirthDeps({ backendCall: () => { unknownCalls++; } });
    assert.throws(() => birth.cmdNew(), /Unknown node\.json schema/);
    assert.equal(unknownCalls, 0);
    assert.deepEqual(readFileSync(unknownPath), unknownBytes);
    assert.equal(meta.readMeta(unknownAddress), null);
  } finally {
    birth.setBirthDeps();
    state.args._ = oldArgs;
    state.args.role = oldRole;
    if (oldBackend === undefined) delete state.args.backend;
    else state.args.backend = oldBackend;
  }
});

test('birth removes the just-published profile when passport publication fails', () => {
  const address = 'birth-passport-failure';
  const oldArgs = state.args._;
  const oldRole = state.args.role;
  const oldBackend = state.args.backend;
  try {
    state.args._ = [address];
    state.args.role = 'failure-test';
    state.args.backend = 'claude';
    mkdirSync(state.cellDir(address), { recursive: true });
    birth.setBirthDeps({
      backendCall: () => ({ isError: false, result: 'born', sessionId: 'failed-passport-session', costUsd: 0, costAvailable: true }),
      writePassport: () => { throw new Error('injected passport write failure'); },
    });
    assert.throws(() => birth.cmdNew(), /injected passport write failure/);
    assert.equal(meta.readMeta(address), null);
    assert.equal(existsSync(join(state.cellDir(address), 'node.json')), false);
    assert.equal(existsSync(join(state.cellDir(address), 'agent.ktav')), false);
  } finally {
    birth.setBirthDeps();
    state.args._ = oldArgs;
    state.args.role = oldRole;
    if (oldBackend === undefined) delete state.args.backend;
    else state.args.backend = oldBackend;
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

test('birth git seam runs after passport publication and reset restores defaults', () => {
  const address = 'birth-git-hook';
  const oldArgs = state.args._; const oldRole = state.args.role; const oldBackend = state.args.backend;
  let initCalls = 0;
  try {
    state.args._ = [address]; state.args.role = 'git-hook'; state.args.backend = 'claude';
    birth.setBirthDeps({
      backendCall: () => ({ isError: false, result: 'born', sessionId: 'hook-session', costUsd: 0, costAvailable: true }),
      initGit: () => { initCalls++; },
    });
    birth.cmdNew();
    assert.equal(initCalls, 1);
    assert.ok(meta.readMeta(address));
    birth.setBirthDeps();
    state.args._ = ['birth-git-hook-failed'];
    birth.setBirthDeps({
      backendCall: () => ({ isError: false, result: 'born', sessionId: 'failed-hook-session', costUsd: 0, costAvailable: true }),
      writePassport: () => { throw new Error('passport failed before git'); },
      initGit: () => { initCalls++; },
    });
    assert.throws(() => birth.cmdNew(), /passport failed before git/);
    assert.equal(initCalls, 1);
  } finally {
    birth.setBirthDeps(); state.args._ = oldArgs; state.args.role = oldRole;
    if (oldBackend === undefined) delete state.args.backend; else state.args.backend = oldBackend;
  }
});


const format = await import('../../../../skills/agent-new/assets/lib/coordination/format.js');
const metaRoot = join(birthSandbox, '_meta');
const configFile = join(metaRoot, 'config.json');
const rootKtavFile = join(birthSandbox, 'config.ktav');

// config.ktav lives at the agents root, outside _meta: a stale one would make
// every empty-tree test read a current format-7 tree.
function emptyTree() {
  rmSync(metaRoot, { recursive: true, force: true });
  rmSync(rootKtavFile, { force: true });
}
function storedFormat() {
  return existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')).format_version : undefined;
}
function rootBirth(address, sessionId) {
  const saved = { _: state.args._, role: state.args.role, backend: state.args.backend };
  state.args._ = [address];
  state.args.role = 'stamp';
  state.args.backend = 'claude';
  birth.setBirthDeps({ backendCall: () => ({ isError: false, result: 'born', sessionId, costUsd: 0, costAvailable: true }) });
  try {
    birth.cmdNew();
  } finally {
    birth.setBirthDeps();
    state.args._ = saved._;
    state.args.role = saved.role;
    if (saved.backend === undefined) delete state.args.backend;
    else state.args.backend = saved.backend;
  }
}
function capturedErrors(fn) {
  const lines = [];
  const original = console.error;
  console.error = (line) => lines.push(String(line));
  try { fn(); } finally { console.error = original; }
  return lines;
}

test('the first birth into an empty tree stamps the engine format', () => {
  emptyTree();
  rootBirth('stamp-first', 'stamp-session-1');
  assert.equal(storedFormat(), format.ENGINE_FORMAT_VERSION);
  assert.equal(format.readTreeFormat(), format.ENGINE_FORMAT_VERSION);
});

test('a birth into a tree that already has nodes does not stamp it', () => {
  emptyTree();
  meta.writeMeta('stamp-legacy', {
    address: 'stamp-legacy', role: 'old', parent: null, children: [], contacts: [],
    ledger: {}, sessions: { main: { id: 'old-id', state: 'open', calls: 0, cost_usd: 0 } },
  });
  rootBirth('stamp-after-legacy', 'stamp-session-2');
  assert.equal(storedFormat(), undefined);
  assert.equal(format.readTreeFormat(), 0);
});

test('later births keep an already stamped tree at the engine format', () => {
  emptyTree();
  rootBirth('stamp-again-a', 'stamp-session-3');
  rootBirth('stamp-again-b', 'stamp-session-4');
  assert.equal(storedFormat(), format.ENGINE_FORMAT_VERSION);
});

test('a failed stamp is reported on stderr and never thrown', () => {
  emptyTree();
  mkdirSync(configFile, { recursive: true }); // config.json as a directory: unreadable as a file
  const lines = capturedErrors(() => format.stampFirstBirth('stamp-direct'));
  rmSync(configFile, { recursive: true, force: true });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /could not stamp the tree format after the first birth on stamp-direct/);
});

test('an empty project prints nothing from the gate; a config alone is not empty', () => {
  emptyTree();
  const lines = [];
  format.checkTreeFormat('tree', { writeError: (line) => lines.push(line) });
  assert.deepEqual(lines, []);
  meta.writeLegacyConfig({ depth_max: 4, fanout_max: 6, budget_usd: null });
  format.checkTreeFormat('tree', { writeError: (line) => lines.push(line) });
  assert.equal(lines.length, 1);
  emptyTree();
});
