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
    writeFileSync: () => { throw failure(++writes === 1 ? 'EEXIST' : 'EACCES'); },
    readFileSync: () => JSON.stringify({ token: '99999-1', target: 'lock' }),
    unlinkSync: (path) => removed.push(path),
  }, () => {
    assert.throws(() => claimReclaimedPath('lock', 'old', '{}', true), { code: 'EACCES' });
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
