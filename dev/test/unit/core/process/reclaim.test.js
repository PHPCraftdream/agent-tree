import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimReclaimedPath, processDeps } from '../../../../../skills/agent-new/assets/lib/coordination/locks-core.js';

const failure = (code) => Object.assign(new Error(code), { code });
function withDeps(overrides, fn) {
  const saved = { ...processDeps };
  Object.assign(processDeps, {
    platform: 'win32', sleep: () => {}, renameSync: () => {},
    kill: () => { throw failure('ESRCH'); },
  }, overrides);
  try { fn(); } finally { Object.assign(processDeps, saved); }
}

test('a failed guard recreation propagates and does not remove another guard', () => {
  let writes = 0;
  const removed = [];
  withDeps({
    writeFileSync: () => { throw failure(++writes === 1 ? 'EEXIST' : 'EIO'); },
    readFileSync: () => JSON.stringify({ token: '99999-1', target: 'lock' }),
    unlinkSync: (path) => removed.push(path),
  }, () => {
    assert.throws(() => claimReclaimedPath('lock', 'old', '{}', true), { code: 'EIO' });
    assert.deepEqual(removed, ['lock.reclaim.steal']);
  });
});

test('a formerly torn lock that now parses belongs to its new writer', () => {
  const removed = [];
  withDeps({
    writeFileSync: () => {},
    readFileSync: () => JSON.stringify({ token: 'new-owner' }),
    unlinkSync: (path) => removed.push(path),
  }, () => {
    assert.equal(claimReclaimedPath('lock', null, '{}', false), false);
    assert.deepEqual(removed, ['lock.reclaim']);
  });
});

test('exclusive-create races refuse ownership and release only our guard', () => {
  for (const code of ['EEXIST', 'EIO']) {
    const removed = [];
    withDeps({
      writeFileSync: (path) => { if (path === 'lock') throw failure(code); },
      readFileSync: () => JSON.stringify({ token: 'corpse' }),
      unlinkSync: (path) => removed.push(path),
    }, () => {
      const claim = () => claimReclaimedPath('lock', 'corpse', '{}', true);
      if (code === 'EEXIST') assert.equal(claim(), false);
      else assert.throws(claim, { code });
      assert.deepEqual(removed, ['lock', 'lock.reclaim']);
    });
  }
});

test('an empty stolen guard copy is discarded without touching the lock', () => {
  const removed = [];
  withDeps({
    writeFileSync: () => { throw failure('EEXIST'); },
    readFileSync: (path) => path.endsWith('.steal') ? '' : JSON.stringify({ token: '99999-1', target: 'lock' }),
    unlinkSync: (path) => removed.push(path),
  }, () => {
    assert.equal(claimReclaimedPath('lock', 'corpse', '{}', true), false);
    assert.deepEqual(removed, ['lock.reclaim.steal']);
  });
});

test('a Windows transient name conflict is retried once after a successful directory probe: guard and final creates recover', () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    const removed = [];
    let guardWrites = 0;
    let probes = 0;
    withDeps({
      writeFileSync: (path) => {
        if (path === 'lock.reclaim') {
          guardWrites++;
          if (guardWrites === 1) throw failure(code);
          return;
        }
        if (path.includes('.probe-')) probes++;
      },
      readFileSync: () => JSON.stringify({ token: 'corpse' }),
      unlinkSync: (path) => { if (!path.includes('.probe-')) removed.push(path); },
    }, () => {
      assert.equal(claimReclaimedPath('lock', 'corpse', '{}', true), true);
      assert.equal(guardWrites, 2);
      assert.equal(probes, 1);
      assert.deepEqual(removed, ['lock', 'lock.reclaim']);
    });
  }
  let lockWrites = 0;
  let probes = 0;
  const removed = [];
  withDeps({
    writeFileSync: (path) => {
      if (path === 'lock') {
        lockWrites++;
        if (lockWrites === 1) throw failure('EPERM');
        return;
      }
      if (path.includes('.probe-')) probes++;
    },
    readFileSync: () => JSON.stringify({ token: 'corpse' }),
    unlinkSync: (path) => { if (!path.includes('.probe-')) removed.push(path); },
  }, () => {
    assert.equal(claimReclaimedPath('lock', 'corpse', '{}', true), true);
    assert.equal(lockWrites, 2);
    assert.equal(probes, 1);
    assert.deepEqual(removed, ['lock', 'lock.reclaim']);
  });
});

test('a name pending deletion longer than one retry is waited for; another error meanwhile ends the wait', () => {
  for (const later of [null, 'EEXIST', 'EIO']) {
    let lockWrites = 0;
    let waits = 0;
    const original = failure('EPERM');
    withDeps({
      sleep: () => { waits++; },
      writeFileSync: (path) => {
        if (path !== 'lock') return;
        lockWrites++;
        if (lockWrites === 1) throw original;
        if (lockWrites < 5) throw failure(lockWrites % 2 ? 'EBUSY' : 'EPERM');
        if (later) throw failure(later);
      },
      readFileSync: () => JSON.stringify({ token: 'corpse' }),
      unlinkSync: () => {},
    }, () => {
      const claim = () => claimReclaimedPath('lock', 'corpse', '{}', true);
      if (later === 'EIO') assert.throws(claim, (e) => e === original);
      else assert.equal(claim(), later === null);
      assert.equal(lockWrites, 5);
      assert.equal(waits, 3);
    });
  }
});

test('a persistent permission failure on a claim create throws the original error after a bounded wait, without reclaim analysis', () => {
  const original = failure('EACCES');
  let waited = 0;
  let writes = 0;
  let probes = 0;
  let reads = 0;
  const removed = [];
  withDeps({
    sleep: (ms) => { waited += ms; },
    writeFileSync: (path) => {
      writes++;
      if (path === 'lock.reclaim') throw original;
      probes++;
    },
    readFileSync: () => { reads++; return '{}'; },
    unlinkSync: (path) => { if (!path.includes('.probe-')) removed.push(path); },
  }, () => {
    assert.throws(() => claimReclaimedPath('lock', 'corpse', '{}', true), (e) => e === original);
    assert.equal(waited, 2000);
    assert.equal(writes, 2 + 101, 'guard create, probe create, one retry at once and one per 20 ms step');
    assert.equal(probes, 1);
    assert.equal(reads, 0, 'no corpse or guard analysis was started');
    assert.deepEqual(removed, []);
  });
  const dirRefused = failure('EPERM');
  let lockWrites = 0;
  let probeWrites = 0;
  withDeps({
    writeFileSync: (path) => {
      if (path === 'lock.reclaim') { lockWrites++; throw dirRefused; }
      probeWrites++;
      throw failure('EPERM');
    },
    readFileSync: () => { throw new Error('must not read'); },
    unlinkSync: () => { throw new Error('must not unlink'); },
  }, () => {
    assert.throws(() => claimReclaimedPath('lock', 'corpse', '{}', true), (e) => e === dirRefused);
    assert.equal(lockWrites, 1);
    assert.equal(probeWrites, 1);
  });
});

test('a transient conflict on the guarded re-create is retried once; losing that retry to EEXIST stays a lost claim', () => {
  for (const outcome of ['retry-ok', 'retry-eexist']) {
    const removed = [];
    let guardWrites = 0;
    withDeps({
      writeFileSync: (path) => {
        if (path === 'lock.reclaim') {
          guardWrites++;
          if (guardWrites === 1) throw failure('EEXIST');
          if (guardWrites === 2) throw failure('EPERM');
          if (outcome === 'retry-eexist') throw failure('EEXIST');
          return;
        }
        if (path.includes('.probe-')) return;
      },
      readFileSync: (path) => {
        if (path === 'lock.reclaim' || path === 'lock.reclaim.steal') return JSON.stringify({ token: '99999-1', target: 'lock' });
        return JSON.stringify({ token: 'corpse' });
      },
      unlinkSync: (path) => { if (!path.includes('.probe-')) removed.push(path); },
    }, () => {
      const claimed = claimReclaimedPath('lock', 'corpse', '{}', true);
      if (outcome === 'retry-ok') {
        assert.equal(claimed, true);
        assert.deepEqual(removed, ['lock.reclaim.steal', 'lock', 'lock.reclaim']);
      } else {
        assert.equal(claimed, false);
        assert.deepEqual(removed, ['lock.reclaim.steal']);
      }
    });
  }
});

test('a final create whose evidence-gated retry loses to EEXIST is a lost claim; non-Windows permission errors are never probed or retried', () => {
  const removed = [];
  let lockWrites = 0;
  withDeps({
    writeFileSync: (path) => {
      if (path === 'lock') {
        lockWrites++;
        throw failure(lockWrites === 1 ? 'EPERM' : 'EEXIST');
      }
      if (path.includes('.probe-')) return;
    },
    readFileSync: () => JSON.stringify({ token: 'corpse' }),
    unlinkSync: (path) => { if (!path.includes('.probe-')) removed.push(path); },
  }, () => {
    assert.equal(claimReclaimedPath('lock', 'corpse', '{}', true), false);
    assert.equal(lockWrites, 2);
    assert.deepEqual(removed, ['lock', 'lock.reclaim']);
  });
  const original = failure('EPERM');
  let writes = 0;
  withDeps({
    platform: 'linux',
    writeFileSync: () => { writes++; throw original; },
  }, () => {
    assert.throws(() => claimReclaimedPath('lock', 'corpse', '{}', true), (e) => e === original);
    assert.equal(writes, 1);
  });
});
