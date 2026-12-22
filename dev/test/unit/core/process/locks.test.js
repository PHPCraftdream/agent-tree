import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'agent-tree-locks-'));
process.env.AT_MUTEX_WAIT_MS = '5';
process.argv = ['node', 'locks', 'status', '--agents-root', root];
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const locks = await import('../../../../../skills/agent-new/assets/lib/coordination/locks-core.js');

test.after(() => rmSync(root, { recursive: true, force: true }));
const address = 'agent';

test('process tokens classify malformed, live, dead, and reused identities', () => {
  const token = locks.newLockToken();
  assert.equal(locks.tokenPid(token), process.pid);
  assert.equal(locks.tokenPid('nope'), null);
  assert.equal(locks.tokenLiveness(token), 'alive');
  assert.equal(locks.tokenOwnerAlive(token), true);
  assert.equal(locks.tokenLiveness(`${process.pid}-1-0`), process.platform === 'linux' ? 'dead' : 'unknown');
  assert.equal(locks.tokenLiveness(`${process.pid + 999999}-1`), 'dead');
  assert.equal(locks.tokenOwnerAlive(null), false);
  assert.equal(locks.lockStaleMs({ timeout_ms: '10' }), 10 + state.LOCK_STALE_GRACE_MS);
  assert.equal(locks.lockStaleMs({ timeout_ms: 0 }), state.LOCK_STALE_MS);
  const old = { ...locks.processDeps };
  try {
    locks.processDeps.kill = () => {};
    locks.processDeps.readFileSync = () => { throw Object.assign(new Error('hidden'), { code: 'EACCES' }); };
    assert.equal(locks.tokenLiveness('12345-1-fingerprint'), 'unknown');
    locks.processDeps.readFileSync = () => `12346 (cmd) S ${Array(18).fill('0').join(' ')} 99`;
    assert.equal(locks.tokenLiveness('12346-2-99'), process.platform === 'linux' ? 'alive' : 'unknown');
  } finally {
    Object.assign(locks.processDeps, old);
  }
});

test('claimReclaimedPath fences concurrent reclaimers and releases ownership', () => {
  const p = join(root, 'claim');
  mkdirSync(root, { recursive: true });
  writeFileSync(p, JSON.stringify({ token: '999999-1' }));
  const body = JSON.stringify({ token: 'new-token' });
  assert.equal(locks.claimReclaimedPath(p, '999999-1', body, true), true);
  assert.equal(readFileSync(p, 'utf8'), body);
  writeFileSync(p + '.reclaim', JSON.stringify({ token: locks.newLockToken(), target: p }));
  assert.equal(locks.claimReclaimedPath(p, 'new-token', body, true), false);
  rmSync(p + '.reclaim', { force: true });
  locks.releaseTokenChecked(p, 'new-token');
  assert.equal(existsSync(p), false);
  assert.equal(locks.claimReclaimedPath(p, undefined, body, false), true);
  locks.releaseTokenChecked(p, 'wrong');
  assert.equal(existsSync(p), true);
  locks.releaseTokenChecked(p, 'new-token');
  writeFileSync(p + '.reclaim', JSON.stringify({ token: '999999-1', target: p }));
  assert.equal(locks.claimReclaimedPath(p, undefined, body, false), true);
  locks.releaseTokenChecked(p, 'new-token');
  writeFileSync(p + '.reclaim', JSON.stringify({ token: '999999-1', target: p }));
  const oldDeps = { ...locks.processDeps };
  let writes = 0;
  locks.processDeps.writeFileSync = (...args) => {
    writes++;
    if (writes > 1) throw Object.assign(new Error('guard race'), { code: 'EEXIST' });
    return writeFileSync(...args);
  };
  locks.processDeps.sleep = () => {};
  try { assert.equal(locks.claimReclaimedPath(p, undefined, body, false), false); }
  finally { Object.assign(locks.processDeps, oldDeps); rmSync(p + '.reclaim', { force: true }); }
  writeFileSync(p + '.reclaim', JSON.stringify({ token: '999999-1', target: p }));
  const savedRead = locks.processDeps.readFileSync;
  let reads = 0;
  locks.processDeps.readFileSync = (...args) => {
    reads++;
    return reads === 1 ? savedRead(...args) : JSON.stringify({ token: 'wrong', target: p });
  };
  try { assert.equal(locks.claimReclaimedPath(p, undefined, body, false), false); }
  finally { locks.processDeps.readFileSync = savedRead; rmSync(p + '.reclaim', { force: true }); }
});

test('session locks acquire, refuse busy, reclaim dead locks, and release safely', () => {
  const token = locks.acquireLock(address, 'main', 'test', 1000);
  assert.equal(typeof token, 'string');
  assert.throws(() => locks.acquireLock(address, 'main', 'again'), (e) => e.code === 7);
  locks.releaseLock(address, 'main', 'different-token');
  assert.equal(existsSync(state.lockPath(address, 'main')), true);
  locks.releaseLock(address, 'main', token);
  assert.equal(existsSync(state.lockPath(address, 'main')), false);
  mkdirSync(join(state.metaDir(address), 'locks'), { recursive: true });
  writeFileSync(state.lockPath(address, 'main'), JSON.stringify({ started_at: '2000-01-01', token: '999999-1' }));
  const reclaimed = locks.acquireLock(address, 'main', 'retry');
  locks.releaseLock(address, 'main', reclaimed);
  assert.throws(() => locks.dieNoSession(address, 'missing'), (e) => e.code === 8);
  assert.throws(() => locks.sessionBusyDie(address, 'missing', 'test'), (e) => e.code === 7);
  const sidecar = state.lockPath(address, 'guarded') + '.orphan-suspected';
  mkdirSync(join(state.metaDir(address), 'locks'), { recursive: true });
  writeFileSync(sidecar, JSON.stringify({ token: 'x' }));
  assert.throws(() => locks.acquireLock(address, 'guarded', 'test'), (e) => e.code === 7);
  rmSync(sidecar, { force: true });
  const old = { ...locks.sessionDeps };
  locks.sessionDeps.claimReclaimedPath = () => false;
  writeFileSync(state.lockPath(address, 'race'), JSON.stringify({ started_at: '2000-01-01', token: '999999-1' }));
  try { assert.throws(() => locks.acquireLock(address, 'race', 'test'), (e) => e.code === 7); }
  finally { Object.assign(locks.sessionDeps, old); rmSync(state.lockPath(address, 'race'), { force: true }); }
  assert.throws(() => locks.suspectedOrphanDie(address, 'bad', {}), (e) => e.code === 7);
});

test('orphan classification and marking preserve lock ownership', () => {
  const token = locks.acquireLock(address, 'orphan', 'test');
  assert.equal(locks.isTimeoutKilledResult('Killed by the 1-minute call timeout'), true);
  assert.equal(locks.isTimeoutKilledResult('ordinary error'), false);
  assert.equal(locks.isOrphanSuspectResult({ isError: true, orphanPossible: true }), true);
  assert.equal(locks.isOrphanSuspectResult({ isError: true, orphanPossible: false }), false);
  assert.equal(locks.isOrphanSuspectResult({ isError: true, result: 'Killed by the 1-minute call timeout' }), true);
  assert.equal(locks.isOrphanSuspectResult({ isError: false, orphanPossible: true }), false);
  state.setBackendMalformed({ orphanPossible: true });
  assert.equal(locks.isOrphanSuspectResult(undefined), true);
  state.clearBackendMalformed();
  assert.equal(locks.markLockSuspectedOrphan(address, 'orphan', token), true);
  assert.equal(locks.isOrphanSuspectResult({ isError: true, orphanPossible: true }), true);
  assert.equal(locks.releaseLockOrMarkSuspectedOrphan(address, 'orphan', token, { isError: true, orphanPossible: true }), true);
  assert.equal(existsSync(state.lockPath(address, 'orphan')), true);
  locks.releaseLock(address, 'orphan', token);
  assert.equal(existsSync(state.lockPath(address, 'orphan')), false);
  const failureToken = locks.acquireLock(address, 'mark-fail', 'test');
  const oldDeps = { ...locks.sessionDeps };
  locks.sessionDeps.writeJsonAtomic = () => { throw new Error('rewrite failed'); };
  try {
    assert.equal(locks.markLockSuspectedOrphan(address, 'mark-fail', failureToken), true);
    rmSync(state.lockPath(address, 'mark-fail') + '.orphan-suspected', { force: true });
    locks.sessionDeps.writeFileSync = () => { throw new Error('sidecar failed'); };
    assert.equal(locks.markLockSuspectedOrphan(address, 'mark-fail', failureToken), false);
    assert.equal(locks.releaseLockOrMarkSuspectedOrphan(address, 'mark-fail', failureToken, { isError: true, orphanPossible: true }), true);
  } finally {
    Object.assign(locks.sessionDeps, oldDeps);
    locks.releaseLock(address, 'mark-fail', failureToken);
    rmSync(state.lockPath(address, 'mark-fail') + '.orphan-suspected', { force: true });
  }
  const cleanToken = locks.acquireLock(address, 'clean-release', 'test');
  assert.equal(locks.releaseLockOrMarkSuspectedOrphan(address, 'clean-release', cleanToken, { isError: true, orphanPossible: false }), false);
});

test('lifecycle, reservations, birth markers, and mutex wrappers serialize work', () => {
  const life = locks.acquireLifecycleMutex(address, 'retire');
  assert.equal(locks.lifecycleMutexLive(address), true);
  assert.throws(() => locks.acquireLifecycleMutex(address, 'retire'), (e) => e.code === 7);
  locks.releaseTokenChecked(locks.lifecycleMutexPath(address), life);
  assert.equal(locks.lifecycleMutexLive(address), false);
  assert.throws(() => locks.lifecycleMutexDie(address, 'new'), (e) => e.code === 7);
  writeFileSync(locks.lifecycleMutexPath(address), '{broken');
  assert.equal(locks.lifecycleMutexLive(address), false);
  rmSync(locks.lifecycleMutexPath(address), { force: true });
  mkdirSync(join(state.metaDir(address), 'locks'), { recursive: true });
  writeFileSync(locks.lifecycleMutexPath(address), JSON.stringify({ started_at: '2000-01-01', token: '999999-1' }));
  assert.equal(locks.lifecycleMutexLive(address), false);
  const reclaimedLife = locks.acquireLifecycleMutex(address, 'new');
  locks.releaseTokenChecked(locks.lifecycleMutexPath(address), reclaimedLife);
  const oldMutex = { ...locks.mutexDeps };
  locks.mutexDeps.claimReclaimedPath = () => false;
  writeFileSync(locks.lifecycleMutexPath(address), JSON.stringify({ started_at: '2000-01-01', token: '999999-1' }));
  try { assert.throws(() => locks.acquireLifecycleMutex(address, 'new'), (e) => e.code === 7); }
  finally { Object.assign(locks.mutexDeps, oldMutex); rmSync(locks.lifecycleMutexPath(address), { force: true }); }
  const reservation = locks.reservationPath(address);
  mkdirSync(state.metaDir(address), { recursive: true });
  writeFileSync(reservation, JSON.stringify({ started_at: new Date().toISOString(), token: locks.newLockToken() }));
  assert.equal(locks.reservationLooksLive(address), true);
  locks.releaseAddressReservation(address, 'wrong');
  assert.equal(existsSync(reservation), true);
  locks.releaseAddressReservation(address, JSON.parse(readFileSync(reservation, 'utf8')).token);
  assert.equal(locks.reservationLooksLive(address), false);
  writeFileSync(reservation, JSON.stringify({ started_at: '2000-01-01', token: '999999-1' }));
  assert.equal(locks.reservationLooksLive(address), false);
  rmSync(reservation, { force: true });
  const birth = locks.birthInFlightPath(address, 'child');
  mkdirSync(join(state.metaDir(address), 'locks'), { recursive: true });
  writeFileSync(birth, JSON.stringify({ started_at: new Date().toISOString(), token: locks.newLockToken() }));
  assert.equal(locks.birthInFlightRecordLive(JSON.parse(readFileSync(birth, 'utf8'))), true);
  assert.equal(locks.birthInFlightRecordLive({ started_at: '2000-01-01', token: '999999-1' }), false);
  assert.equal(locks.parentHasLiveBirthInFlight(address), true);
  rmSync(birth, { force: true });
  assert.equal(locks.parentHasLiveBirthInFlight(address), false);
  assert.equal(locks.withCellMutex(address, 'unit', () => 7), 7);
  assert.equal(locks.withRootMutex('unit', () => 8), 8);
  assert.equal(locks.withConfigMutex(() => 9), 9);
  const torn = join(root, 'torn.mutex');
  writeFileSync(torn, '');
  assert.equal(locks.withMutexAt(torn, 'torn', () => 10), 10);
  rmSync(torn, { force: true });
  writeFileSync(torn, '');
  const savedClaim = locks.mutexDeps.claimReclaimedPath;
  locks.mutexDeps.claimReclaimedPath = () => false;
  try { assert.throws(() => locks.withMutexAt(torn, 'lost claim', () => 0), (e) => e instanceof state.MutexTimeoutError); }
  finally { locks.mutexDeps.claimReclaimedPath = savedClaim; rmSync(torn, { force: true }); }
});

test('mutex timeout honors fail-closed and typed deadline behavior', () => {
  const p = join(root, 'held.mutex');
  mkdirSync(root, { recursive: true });
  writeFileSync(p, JSON.stringify({ started_at: new Date().toISOString(), token: locks.newLockToken() }));
  assert.equal(locks.withMutexAt(p, 'read', () => 'no', { failClosed: true }), locks.MUTEX_TIMEOUT);
  assert.throws(() => locks.withMutexAt(p, 'write', () => 'no'), (e) => e instanceof state.MutexTimeoutError && e.code === 7);
  rmSync(p, { force: true });
});

test('withMutexAt retries a Windows transient name conflict after a probe, and gives the original error on a persistent refusal', () => {
  const p = join(root, 'win-conflict.mutex');
  mkdirSync(root, { recursive: true });
  const oldMutex = { ...locks.mutexDeps };
  const oldDeps = { ...locks.processDeps };
  try {
    locks.processDeps.platform = 'win32';
    let lockWrites = 0;
    let probeWrites = 0;
    let bodyRuns = 0;
    locks.mutexDeps.writeFileSync = (path, ...rest) => {
      if (path === p) {
        lockWrites++;
        if (lockWrites === 1) throw Object.assign(new Error('name pending deletion'), { code: 'EPERM' });
        return writeFileSync(path, ...rest);
      }
      probeWrites++;
      return writeFileSync(path, ...rest);
    };
    assert.equal(locks.withMutexAt(p, 'win-transient', () => { bodyRuns++; return 'acquired'; }), 'acquired');
    assert.equal(bodyRuns, 1);
    assert.equal(lockWrites, 2);
    assert.equal(probeWrites, 1);
    assert.equal(existsSync(p), false);

    const persistent = Object.assign(new Error('persistent denied'), { code: 'EACCES' });
    const p2 = join(root, 'win-persist.mutex');
    lockWrites = 0;
    probeWrites = 0;
    locks.mutexDeps.writeFileSync = (path) => {
      if (path === p2) { lockWrites++; throw persistent; }
      probeWrites++;
    };
    let waited = 0;
    locks.processDeps.sleep = (ms) => { waited += ms; };
    assert.throws(() => locks.withMutexAt(p2, 'win-persist', () => { bodyRuns++; return 'no'; }), (e) => e === persistent);
    assert.equal(waited, 2000, 'a persistent refusal waits its own short limit, not the mutex deadline');
    assert.equal(lockWrites, 102);
    assert.equal(probeWrites, 1);
    assert.equal(bodyRuns, 1, 'the section body must not run on a persistent refusal');

    const unreachable = Object.assign(new Error('access denied'), { code: 'EPERM' });
    const p3 = join(root, 'win-probe-fails.mutex');
    lockWrites = 0;
    probeWrites = 0;
    locks.mutexDeps.writeFileSync = (path) => {
      if (path === p3) { lockWrites++; throw unreachable; }
      probeWrites++;
      throw Object.assign(new Error('dir denied'), { code: 'EACCES' });
    };
    assert.throws(() => locks.withMutexAt(p3, 'win-probe-fails', () => { bodyRuns++; return 'no'; }), (e) => e === unreachable);
    assert.equal(lockWrites, 1);
    assert.equal(probeWrites, 1);
    assert.equal(bodyRuns, 1);

    locks.mutexDeps.writeFileSync = () => { throw Object.assign(new Error('disk gone'), { code: 'EIO' }); };
    assert.throws(() => locks.withMutexAt(join(root, 'eio.mutex'), 'eio', () => 'no'), { code: 'EIO' });
    assert.equal(probeWrites, 1, 'a non-permission error is never probed');
    locks.processDeps.platform = 'linux';
    locks.mutexDeps.writeFileSync = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); };
    assert.throws(() => locks.withMutexAt(join(root, 'posix.mutex'), 'posix', () => 'no'), { code: 'EPERM' });
    assert.equal(probeWrites, 1, 'a POSIX permission error is never probed');
  } finally {
    Object.assign(locks.mutexDeps, oldMutex);
    Object.assign(locks.processDeps, oldDeps);
    rmSync(p, { force: true });
  }
});

// #105: a lock refused because its directory is closed (a harness sandbox, permissions).
const refusal = (code) => Object.assign(new Error(code), { code });
const thrower = (code) => () => { throw refusal(code); };

function withSeams(seams, fn) {
  const saved = seams.map(([target]) => ({ ...target }));
  for (const [target, overrides] of seams) Object.assign(target, overrides);
  try { return fn(); } finally { seams.forEach(([target], i) => Object.assign(target, saved[i])); }
}
const closed = (code) => (error) => error instanceof state.EngineDie && error.closedDirectory === true
  && new RegExp(`writing in "<agents-root>[^"]*" is denied \\(${code}\\)`).test(error.message) && !error.message.includes(root);

test('a closed directory is named for every kind of lock', () => {
  for (const code of ['EPERM', 'EACCES', 'EROFS']) {
    const probe = [locks.processDeps, { platform: 'linux', writeFileSync: thrower(code) }];
    for (const seam of [{ writeFileSync: thrower(code) }, { mkdirSync: thrower(code) }]) {
      withSeams([probe, [locks.mutexDeps, seam], [locks.sessionDeps, seam]], () => {
        assert.throws(() => locks.withMutexAt(join(root, 'absent', 'x.mutex'), 'x', () => 'no'), closed(code));
        assert.throws(() => locks.acquireLifecycleMutex('closed', 'retire'), closed(code));
        assert.throws(() => locks.acquireLock('closed', 'main', 'send'), closed(code));
      });
    }
  }
});

test('a directory that still takes a probe file keeps the original error: a name race is not a sandbox', () => {
  for (const [code, probeWrite] of [['EPERM', writeFileSync], ['EPERM', thrower('EIO')], ['EIO', thrower('EPERM')]]) {
    const seam = { writeFileSync: thrower(code) };
    withSeams([[locks.processDeps, { platform: 'linux', writeFileSync: probeWrite }], [locks.sessionDeps, seam], [locks.mutexDeps, seam]], () => {
      assert.throws(() => locks.acquireLock('closed', 'main', 'send'), { code });
      assert.throws(() => locks.acquireLifecycleMutex('closed', 'retire'), { code });
    });
  }
});

test('only a refusal before the first write is marked as such; wrapped mkdir errors are unwrapped', () => {
  const marked = (enter) => {
    const error = Object.assign(new state.EngineDie('closed', 1), { closedDirectory: true });
    const lock = (body) => { if (enter) return body(); throw error; };
    assert.throws(() => locks.beforeFirstWrite(lock, () => { throw error; }), (e) => e === error);
    return error.preWork?.reason;
  };
  assert.equal(marked(false), 'directory_not_writable');
  assert.equal(marked(true), undefined);
  assert.equal(locks.beforeFirstWrite((body) => body(), () => 'ran'), 'ran');

  const wrapped = (cause) => Object.assign(new Error('wrapper'), { cause });
  for (const error of [wrapped(undefined), wrapped(refusal('EIO'))]) {
    assert.throws(() => locks.openLockDirectory(() => { throw error; }, root), (e) => e === error);
  }
  withSeams([[locks.processDeps, { writeFileSync: thrower('EPERM') }]], () => {
    assert.throws(() => locks.openLockDirectory(() => { throw wrapped(refusal('EPERM')); }, root), closed('EPERM'));
  });
});
