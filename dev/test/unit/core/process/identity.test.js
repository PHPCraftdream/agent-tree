import { test } from 'node:test';
import assert from 'node:assert/strict';
import { processDeps, tokenLiveness } from '../../../../../skills/agent-new/assets/lib/coordination/locks-core.js';

test('Linux process identity parses parenthesized names and detects PID reuse', () => {
  const previous = { ...processDeps };
  try {
    processDeps.platform = 'linux';
    processDeps.kill = () => {};
    processDeps.readFileSync = (path) => {
      assert.match(path, /^\/proc\/9100[12]\/stat$/);
      return `91001 (worker (with spaces)) S ${Array(18).fill('0').join(' ')} 1234`;
    };
    assert.equal(tokenLiveness('91001-1-1234'), 'alive');
    assert.equal(tokenLiveness('91002-1-9999'), 'dead');
  } finally { Object.assign(processDeps, previous); }
});

test('unavailable or malformed Linux start times preserve conservative ownership', () => {
  const previous = { ...processDeps };
  try {
    processDeps.platform = 'linux';
    processDeps.kill = () => {};
    processDeps.readFileSync = () => 'malformed';
    assert.equal(tokenLiveness('91003-1-1234'), 'unknown');
    for (const [pid, code] of [[91004, 'ENOENT'], [91005, 'EACCES']]) {
      processDeps.readFileSync = () => { throw Object.assign(new Error(code), { code }); };
      assert.equal(tokenLiveness(`${pid}-1-1234`), 'unknown');
    }
    processDeps.platform = 'win32';
    processDeps.readFileSync = () => { throw new Error('Must not read proc on Windows'); };
    assert.equal(tokenLiveness('91006-1-1234'), 'unknown');
  } finally { Object.assign(processDeps, previous); }
});
