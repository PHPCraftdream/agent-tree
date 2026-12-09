// Round 16b: cmdCompact used to learn the squeeze leg's orphan-suspect outcome
// only via the typed OrphanSuspectWakeError wake() throws at the END of its
// failure path. Any earlier throw in that same path — appendDialog() against a
// dialog.md that a crashed turn left swapped for a DIRECTORY, runEnd(), a disk
// error — pre-empted the typed error, a generic exception unwound instead,
// lastOut stayed stale, and the finally released the session lock cleanly for
// a process that may still be running. The fix hands the outcome to the owner
// synchronously via wake()'s onBackendOutcome callback the instant callBackend
// returns; this test fault-injects exactly that appendDialog throw and asserts
// the lock is still flagged suspectedOrphan (never released), and a follow-up
// send is refused (exit 7) until locks release --force.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  readStubCalls,
  runEngine,
} from '../../helpers/backend-harness.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const lockPath = (sb, addr, sess) => join(sb.agentsRoot, '_meta', addr, 'locks', `${sess}.json`);

const STUB = `// <sandbox>/assets/backends/claude.js — STUB. Never calls the real claude CLI, never networks.
import { appendFileSync } from 'node:fs';
export const name = 'claude';
export const permissionModel = 'path-scoped'; export const policyEnforced = ['agent_engine', 'agent_push', 'initiative'];
export function call({ message }) {
  message = String(message ?? '');
  const log = process.env.AT_STUB_LOG;
  const rec = (ev) => { if (log) try { appendFileSync(log, JSON.stringify({ ev, t: new Date().toISOString(), preview: message.slice(0, 100) }) + '\\n'); } catch {} };
  rec('start');
  if (message.includes('Condense yourself right now')) {
    // Deliberately does NOT match the timeout-kill sentence — the typed
    // orphanPossible flag alone must drive the classification.
    rec('end');
    return { isError: true, orphanPossible: true, result: 'EWORKERLOST stub: supervision lost, the process may still be running.' };
  }
  rec('end');
  return { isError: false, result: 'STUB-OK: ' + message.slice(0, 200), sessionId: 'stub-' + process.pid, costUsd: 0.01, costAvailable: true, cacheReadTokens: 100 };
}
`;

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

describe('agent-tree runtime: compact keeps the orphan verdict when the salvage path throws', { timeout: 900000 }, () => {
  it('a dialog.md replaced by a directory (appendDialog throws) still leaves the lock flagged suspected-orphan', async () => {
    const sb = makeSandbox();
    try {
      writeFileSync(join(sb.dir, 'assets', 'backends', 'claude.js'), STUB);
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);

      // Fault injection: dialog.md becomes a directory, so the failure path's
      // appendDialog(address, address, address, ...) throws before the typed
      // OrphanSuspectWakeError can.
      const dlg = join(sb.agentsRoot, '_meta', 'a', 'dialog.md');
      rmSync(dlg);
      mkdirSync(dlg);

      const compact = runEngine(sb.dir, ['compact', 'a']);
      assert.notEqual(compact.status, 0, plain(compact.stdout + compact.stderr)); // the injected fault unwinds loudly

      // THE POINT: the lock was NOT released — flagged in place, with the
      // round-15 sidecar beside it.
      assert.equal(existsSync(lockPath(sb, 'a', 'main')), true);
      const lock = JSON.parse(readFileSync(lockPath(sb, 'a', 'main'), 'utf8'));
      assert.equal(lock.suspectedOrphan, true);
      assert.equal(existsSync(lockPath(sb, 'a', 'main') + '.orphan-suspected'), true);

      // Fault removed — a later send must find a normal dialog.md again — and
      // the flagged lock must still refuse a second writer.
      rmSync(dlg, { recursive: true });
      const refused = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(refused.status, 7, plain(refused.stdout + refused.stderr));
      assert.match(plain(refused.stdout + refused.stderr), /suspected-orphan/);
      assert.match(plain(refused.stdout + refused.stderr), /--force/);

      // Only a human force-release hands the session back — and the send that
      // follows is the FIRST new backend call since the squeeze (no second
      // writer ever slipped in while the flag stood).
      const rel = runEngine(sb.dir, ['locks', 'release', 'a', 'main', '--force']);
      assert.equal(rel.status, 0, plain(rel.stdout + rel.stderr));
      assert.equal(existsSync(lockPath(sb, 'a', 'main')), false);
      const ok = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(ok.status, 0, plain(ok.stdout + ok.stderr));

      const starts = readStubCalls(sb.dir).filter((r) => r.ev === 'start');
      assert.equal(starts.length, 3, JSON.stringify(starts.map((r) => r.preview))); // birth + squeeze + post-force send
      assert.match(String(starts[1].preview), /Condense yourself right now/);
      assert.equal(starts[2].preview, 'hi');
    } finally {
      await cleanup(sb);
    }
  });
});
