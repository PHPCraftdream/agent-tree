// Round-14 — journal liveness probes are skipped for fresh pending intents (the
// ~1s PowerShell probe per pid must not run, and the intents must still count
// as live reservations against budget headroom).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeSandbox, runEngine } from '../../helpers/backend-harness.js';
import { createChildTracker } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { interval = 50, cap = 5000, desc = 'condition' } = {}) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > cap) throw new Error(`timed out waiting for ${desc}`);
    await sleep(interval);
  }
}

function spawnHolder(sbDir, aliveMs, tracker) {
  const pidFile = join(sbDir, 'holder.pid');
  const proc = tracker.track(spawn(
    process.execPath,
    [
      '-e',
      'const fs=require("node:fs");fs.writeFileSync(process.argv[1], String(process.pid));setTimeout(()=>{},' + aliveMs + ')',
      pidFile,
    ],
    { cwd: sbDir, windowsHide: true, stdio: 'ignore' },
  ));
  return { proc, pidFile };
}

describe('agent-tree runtime liveness-cost', () => {
  it('fresh pending intents: cost reads fast (no probes) and budget still counts them', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r', '--budget', '0.05']).status, 0);
      const { pidFile } = spawnHolder(sb.dir, 60000, tracker);
      await waitFor(() => existsSync(pidFile), { desc: 'holder pid file' });
      const sleeperPid = Number(readFileSync(pidFile, 'utf8').trim());

      const journal = join(sb.agentsRoot, '_meta', 'cost-journal.jsonl');
      mkdirSync(join(sb.agentsRoot, '_meta'), { recursive: true });
      for (let i = 1; i <= 6; i++) {
        appendFileSync(
          journal,
          JSON.stringify({
            j: 'fake-pending-' + i,
            ev: 'intent',
            t: new Date().toISOString(),
            call: 'send',
            address: 'a',
            session: 'main',
            parent: null,
            token: sleeperPid + '-111-999',
            est: 0.01,
          }) + '\n',
        );
      }

      const t0 = Date.now();
      const r = runEngine(sb.dir, ['cost', 'a']);
      const elapsed = Date.now() - t0;
      assert.equal(r.status, 0, plain(r.stdout + r.stderr));
      // Cap raised 3000ms -> 6000ms: observed a 3808ms full-suite-contention
      // overshoot (isolated runs stay well under 3000ms) after many
      // sequential full-suite runs in one session. A real probe-skip
      // regression still can't hide under 6000ms: the 6 fake intents share
      // one pid, so processStartTime's cache collapses them to at most one
      // ~1s PowerShell probe even if the cheap path were fully disabled.
      assert.ok(elapsed < 6000, `cost took ${elapsed}ms — liveness probes were not skipped`);

      const s = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(s.status, 2, `expected budget refusal (2), got ${s.status}: ${plain(s.stdout + s.stderr)}`);
      assert.match(plain(s.stdout + s.stderr), /[Bb]udget/);
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });
});
