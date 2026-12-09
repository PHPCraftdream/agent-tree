// Round-16 compact orphan-lock gap (round-15 Finding 2 follow-up): cmdCompact
// holds ONE session lock across BOTH wake() legs (squeeze, rebirth) via
// wake()'s externalLock parameter, so wake() cannot run the shared
// releaseLockOrMarkSuspectedOrphan decision itself — and its normal error
// path dies before returning, which is how cmdCompact's outer finally stayed
// blind and released the lock CLEANLY even on an orphan-suspect outcome (a
// process that may still be alive), immediately letting a second writer in.
// These tests drive each leg separately with a stub backend returning
// { isError: true, orphanPossible: true } and assert that compact dies with
// its usual exit 4 and ordinary error message, the lock is left durably
// flagged suspected-orphan (in-lock flag + sidecar + `locks list`), and an
// immediate follow-up send is refused (exit 7) until a manual
// `locks release --force`.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  runEngine,
  readStubCalls,
} from '../../helpers/backend-harness.js';

const SQUEEZE_MARK = 'Condense yourself right now';
const REBIRTH_MARK = 'You are being reborn on a new session';

const STUB = (leg) => `// <sandbox>/assets/backends/claude.js — STUB. Never calls the real claude CLI, never networks.
import { appendFileSync } from 'node:fs';
export const name = 'claude';
export const permissionModel = 'path-scoped'; export const policyEnforced = ['agent_engine', 'agent_push', 'initiative'];
const ORPHAN_LEG = ${JSON.stringify(leg)};
export function call({ message }) {
  message = String(message ?? '');
  const log = process.env.AT_STUB_LOG;
  const rec = (ev) => { if (log) try { appendFileSync(log, JSON.stringify({ ev, t: new Date().toISOString(), preview: message.slice(0, 100) }) + '\\n'); } catch {} };
  rec('start');
  const orphan = ORPHAN_LEG === 'squeeze'
    ? message.includes('Condense yourself right now')
    : message.includes('You are being reborn on a new session');
  if (orphan) {
    // Deliberately does NOT match /Killed by the \\d+-minute call timeout/ —
    // the typed orphanPossible flag must drive the classification.
    rec('end');
    return { isError: true, orphanPossible: true, result: 'claude RAN but supervision of it was lost — the process may STILL be running and may have written files and committed. (EWORKERLOST) stub backend: spawn worker died without reporting a result — the child process may still be running.' };
  }
  rec('end');
  return { isError: false, result: 'STUB-OK: ' + message.slice(0, 200), sessionId: 'stub-' + process.pid, costUsd: 0.01, costAvailable: true, cacheReadTokens: 100 };
}
`;

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const lockPath = (sb, addr, sess) => join(sb.agentsRoot, '_meta', addr, 'locks', `${sess}.json`);
const startCalls = (sb) => readStubCalls(sb.dir).filter((r) => r.ev === 'start');

async function cleanup(sb) {
  for (let i = 0; i < 5; i++) {
    try {
      sb.cleanup();
      return;
    } catch (e) {
      if (i === 4) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

describe('agent-tree runtime: compact flags the session lock orphan-suspect instead of releasing it', { timeout: 900000 }, () => {
  for (const leg of ['squeeze', 'rebirth']) {
    it(`${leg} leg: an orphanPossible compact leaves the lock flagged suspected-orphan, exits 4, and a follow-up send is refused until --force`, async () => {
      const sb = makeSandbox();
      try {
        writeFileSync(join(sb.dir, 'assets', 'backends', 'claude.js'), STUB(leg));
        assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);

        const compact = runEngine(sb.dir, ['compact', 'a']);
        assert.equal(compact.status, 4, plain(compact.stdout + compact.stderr));
        // The typed hand-off must not change the visible failure contract.
        assert.match(plain(compact.stderr), /returned an error/);

        // Which leg actually orphaned: a squeeze-leg compact pays exactly
        // birth+squeeze (the rebirth never runs); a rebirth-leg compact pays
        // birth+squeeze+rebirth with the squeeze succeeding.
        const starts = startCalls(sb);
        assert.equal(starts.length, leg === 'squeeze' ? 2 : 3, JSON.stringify(starts.map((r) => r.preview)));
        assert.match(String(starts[1].preview), new RegExp(SQUEEZE_MARK));
        if (leg === 'rebirth') {
          assert.match(String(starts[2].preview), new RegExp(REBIRTH_MARK));
        }

        // The lock survives — flagged in place, not deleted, not cleanly released.
        assert.equal(existsSync(lockPath(sb, 'a', 'main')), true);
        const lock = JSON.parse(readFileSync(lockPath(sb, 'a', 'main'), 'utf8'));
        assert.equal(lock.suspectedOrphan, true);
        assert.equal(lock.call, 'compact');
        assert.equal(typeof lock.token, 'string');
        // Round-15 sidecar: the second durable signal written by markLockSuspectedOrphan.
        assert.equal(existsSync(lockPath(sb, 'a', 'main') + '.orphan-suspected'), true);

        // `locks list` sees the suspected-orphan status.
        const ls = runEngine(sb.dir, ['locks', 'list', 'a', '--json']);
        assert.equal(ls.status, 0, plain(ls.stdout + ls.stderr));
        const rows = JSON.parse(ls.stdout);
        assert.ok(
          rows.some((r) => r.session === 'main' && r.status === 'suspected-orphan'),
          JSON.stringify(rows),
        );

        // An immediate follow-up send is refused (exit 7, --force hint) until
        // a human confirms and force-releases.
        const refused = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
        assert.equal(refused.status, 7);
        const out = plain(refused.stdout + refused.stderr);
        assert.match(out, /suspected-orphan/);
        assert.match(out, /--force/);
        assert.equal(JSON.parse(readFileSync(lockPath(sb, 'a', 'main'), 'utf8')).suspectedOrphan, true);

        // Forced release clears it; the session is usable again.
        const rel = runEngine(sb.dir, ['locks', 'release', 'a', 'main', '--force']);
        assert.equal(rel.status, 0, plain(rel.stdout + rel.stderr));
        assert.equal(existsSync(lockPath(sb, 'a', 'main')), false);
        const ok = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
        assert.equal(ok.status, 0, plain(ok.stdout + ok.stderr));
      } finally {
        await cleanup(sb);
      }
    });
  }
});
