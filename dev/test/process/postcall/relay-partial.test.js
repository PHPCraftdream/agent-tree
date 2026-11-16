// Runtime tests for the relay/up asker-leg failure window (round 12 fix).
// A consult wakes and bills the TARGET first; the asker leg runs second. If
// the asker's session is closed/retired by a concurrent command inside that
// window, the old behavior threw the whole command away — a paid-for answer
// silently discarded. These tests force the race deterministically (a
// SLOWCALL stub reply holds the target leg open while the interfering command
// lands) and pin the PARTIAL contract: the target's answer still reaches
// stdout, the reason reaches stderr on a clearly-labeled banner, exit is 0,
// and the asker leg makes NO backend call.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  runEngine,
  runEngineAsync,
  readStubCalls,
} from '../../helpers/backend-harness.js';
import { createChildTracker } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const startCalls = (sb) => readStubCalls(sb.dir).filter((r) => r.ev === 'start').length;

// Windows: rmSync can transiently EPERM while a just-killed child still holds
// handles. Retry a few times before giving up. (Same shape as the lifecycle
// suite's helper.)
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

async function pollFor(path, { interval = 50, cap = 10000 } = {}) {
  const t0 = Date.now();
  while (!existsSync(path)) {
    if (Date.now() - t0 > cap) throw new Error(`timed out waiting for ${path}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

// Asker `a` + consult target `a/b`. Each birth makes one stub call, so the
// baseline after setup is 2. The asker also gets a spare `alt` session: the
// engine refuses to close an agent's ONLY open session, so `alt` is what
// makes closing `main` legal — both for the mid-window interference and for
// the deterministic pre-closed control (which then targets `--session alt`).
function setupDuo(sb) {
  assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
  assert.equal(runEngine(sb.dir, ['new', 'a/b', '--role', 'r'], { stdin: 'brief' }).status, 0);
  assert.equal(runEngine(sb.dir, ['session', 'new', 'a', 'alt']).status, 0);
}

// Starts `relay a --to b` async; the target leg (a/b, main) is held open by a
// slow stub reply, so everything the test does after pollFor(lock) lands
// inside the window between the billed target leg and the asker leg. 20s
// (not 4s): under a full `npm test` run, many test files spawn real
// processes concurrently and each lock-acquiring command pays a real
// PowerShell-spawn tax (PID+start-time verification) — a 4s window was
// observed to occasionally close before the interfering `retire`/`session
// close` command finished its own admission check under that contention,
// making it land AFTER the asker leg had already started for real (a
// legitimately-busy asker, not the race this test means to force).
async function startWindowedRelay(sb, tracker) {
  const run = runEngineAsync(sb.dir, ['relay', 'a', '--to', 'b'], {
    stdin: 'SLOWCALL:20000 consult question',
  });
  const child = run.child;
  tracker.track(child);
  const lock = join(sb.agentsRoot, '_meta', 'a', 'b', 'locks', 'main.json');
  await pollFor(lock); // target leg in flight — the failure window is open
  return { child, done: run.done };
}

describe('agent-tree runtime: consult partial results (asker-leg failure window)', () => {
  it('asker session closed mid-window → exit 0, target answer on stdout, PARTIAL banner, no asker call', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let child = null;
    try {
      setupDuo(sb);
      const before = startCalls(sb);
      const { child: c, done } = await startWindowedRelay(sb, tracker);
      child = c;
      const closer = runEngine(sb.dir, ['session', 'close', 'a', 'main']);
      assert.equal(closer.status, 0, 'interfering close should succeed while a is idle (alt keeps a alive): ' + plain(closer.stderr));
      const fin = await done;
      child = null;
      assert.equal(fin.status, 0, 'partial must not fail the command: ' + plain(fin.stderr));
      assert.ok(fin.stdout.includes('STUB-OK: [from: a -> to: a/b]'), 'paid-for target answer must reach stdout: ' + plain(fin.stdout));
      const err = plain(fin.stderr);
      assert.ok(err.includes('PARTIAL RESULT'), 'banner expected: ' + err);
      assert.ok(err.includes('a/b'), 'banner must name the target: ' + err);
      assert.ok(err.includes('closed'), 'banner must carry the refusal reason: ' + err);
      assert.ok(err.includes("the peer's answer above was NOT processed by a"), 'relay PARTIAL footer expected: ' + err);
      assert.equal(startCalls(sb), before + 1, 'exactly the target leg may be billed — the asker leg made no call');
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('asker retired mid-window → exit 0, target answer on stdout, PARTIAL banner, no asker call', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let child = null;
    try {
      setupDuo(sb);
      const before = startCalls(sb);
      const { child: c, done } = await startWindowedRelay(sb, tracker);
      child = c;
      const r = runEngine(sb.dir, ['retire', 'a']);
      assert.equal(r.status, 0, 'retiring the idle asker should succeed: ' + plain(r.stderr));
      const fin = await done;
      child = null;
      assert.equal(fin.status, 0, 'partial must not fail the command: ' + plain(fin.stderr));
      assert.ok(fin.stdout.includes('STUB-OK: [from: a -> to: a/b]'), 'paid-for answer on stdout: ' + plain(fin.stdout));
      const err = plain(fin.stderr);
      assert.ok(err.includes('PARTIAL RESULT'), 'banner expected: ' + err);
      assert.ok(err.includes('retired'), 'banner must carry the refusal reason: ' + err);
      assert.equal(startCalls(sb), before + 1, 'only the target leg may be billed');
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('preflight still refuses a deterministically pre-closed asker session up front: exit 6, nothing billed, no banner', () => {
    const sb = makeSandbox();
    try {
      setupDuo(sb);
      const before = startCalls(sb);
      assert.equal(runEngine(sb.dir, ['session', 'close', 'a', 'alt']).status, 0);
      const r = runEngine(sb.dir, ['relay', 'a', '--to', 'b', '--session', 'alt'], { stdin: 'hi' });
      assert.equal(r.status, 6);
      const err = plain(r.stderr);
      assert.ok(err.includes('closed'), 'cold preflight refusal expected: ' + err);
      assert.ok(!err.includes('PARTIAL'), 'nothing was billed — this is a full refusal, not a partial: ' + err);
      assert.equal(startCalls(sb), before, 'preflight must fire before the target leg is woken');
    } finally {
      sb.cleanup();
    }
  });

  it('happy-path relay unchanged: exit 0, final answer, two billed legs, no banner', () => {
    const sb = makeSandbox();
    try {
      setupDuo(sb);
      const before = startCalls(sb);
      const r = runEngine(sb.dir, ['relay', 'a', '--to', 'b'], { stdin: 'plain question' });
      assert.equal(r.status, 0, plain(r.stderr));
      const out = plain(r.stdout);
      assert.ok(out.includes('Answer from b:'), 'final (asker-processed) answer expected: ' + out);
      assert.ok(!out.includes('PARTIAL') && !plain(r.stderr).includes('PARTIAL'), 'no banner on the clean path');
      assert.ok(plain(r.stderr).includes('final answer above'));
      assert.equal(startCalls(sb), before + 2, 'both legs billed on the clean path');
    } finally {
      sb.cleanup();
    }
  });
});
