// Regression test (code-review Bug 1): the backend-discovery loop in
// state.js dynamically imports every file under backends/ (except
// claude.js) whenever it decides a command "can wake something" — but that
// decision used to key off the bare top-level word `session`, so `session
// list` (a documented COLD read, see display.js's sessionList) and `session
// close` (a local metadata/lock op, see session-lifecycle.js's
// sessionClose) triggered the same import as `session new`. A backend
// file's top-level code runs at import time, before any try/catch in the
// loop can matter — so importing it for a command that never touches a
// backend is an unwarranted side-effect risk. Only `new`/`send`/`up`/
// `relay`/`compact` (always) and `session new` specifically should import.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeSandbox, runEngine } from '../../helpers/backend-harness.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// A second backend module, never selected via --backend, planted next to the
// stub `claude.js` the harness already writes. state.js's discovery loop
// imports EVERY file in backends/ other than claude.js regardless of which
// backend a command actually asked for, so this file's mere presence is
// enough to detect whether the import loop ran at all. Each import appends
// one line to a log file; runEngine() spawns a fresh process per call, so
// counting lines is an exact per-command import count.
function plantMarkerBackend(sb) {
  const log = join(sb.dir, 'other-backend-import.log');
  const src = `import { appendFileSync } from 'node:fs';\n`
    + `appendFileSync(${JSON.stringify(log)}, 'imported\\n');\n`
    + `export const name = 'other';\n`
    + `export const permissionModel = 'path-scoped'; export const policyEnforced = ['agent_engine', 'agent_push', 'initiative'];\n`
    + `export function call() { return { isError: true, result: 'unused stub' }; }\n`;
  writeFileSync(join(sb.dir, 'assets', 'backends', 'other.js'), src);
  return log;
}

function importCount(log) {
  if (!existsSync(log)) return 0;
  return readFileSync(log, 'utf8').split('\n').filter((l) => l.trim() !== '').length;
}

describe('agent-tree runtime: backend import scope (session subcommands)', () => {
  it('session list/close never import backends/*.js; session new does', () => {
    const sb = makeSandbox();
    try {
      const log = plantMarkerBackend(sb);

      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.equal(birth.status, 0, plain(birth.stderr));

      // A second open session so closing 'main' below isn't refused as
      // last-open — unrelated to what this test measures.
      const opened = runEngine(sb.dir, ['session', 'new', 'a', 'alt']);
      assert.equal(opened.status, 0, plain(opened.stderr));

      const before = importCount(log);

      const list = runEngine(sb.dir, ['session', 'list', 'a']);
      assert.equal(list.status, 0, plain(list.stderr));
      assert.equal(importCount(log), before, 'session list must not import backends/*.js');

      const close = runEngine(sb.dir, ['session', 'close', 'a', 'main']);
      assert.equal(close.status, 0, plain(close.stderr));
      assert.equal(importCount(log), before, 'session close must not import backends/*.js');

      const sessionNew = runEngine(sb.dir, ['session', 'new', 'a', 'third']);
      assert.equal(sessionNew.status, 0, plain(sessionNew.stderr));
      assert.equal(importCount(log), before + 1, 'session new must import backends/*.js exactly once');
    } finally {
      sb.cleanup();
    }
  });
});
