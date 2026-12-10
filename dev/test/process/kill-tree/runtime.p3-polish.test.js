// Round 16 P3 polish — runtime tests spawning the real engine against the stub
// backend (../../helpers/backend-harness.js):
//
// 1. A session name / contact alias colliding case-insensitively with an
//    existing one is refused: NTFS resolves lock paths case-insensitively, so
//    `main` and `Main` used to share one locks/<name>.json while meta.sessions
//    kept both — the logically free one was wrongly refused busy (exit 7)
//    while the other was in flight.
// 2. Task brief needles retry with taskFileName's normalization on a raw
//    miss: `send --task Some-Name` writes `...-some-name.md`, and the
//    IDENTICAL casing `--task-resume Some-Name` / `task done Some-Name` used
//    to miss it.
// 3. COMMAND_FLAGS.cost is per-subcommand (`cost acknowledge` refuses --json;
//    plain `cost` and `cost unresolved` accept it), and a birth
//    under a RETIRED parent refuses up front (exit 6) instead of succeeding
//    into a child whose every `up` would be refused.
// 4. gitCell bounds every invocation (AT_GIT_TIMEOUT_MS) and pins its own
//    commits with -c commit.gpgsign=false -c core.hooksPath= (empty): a
//    sleeping pre-commit hook configured for the repo is skipped, and a slow
//    clean filter — which those overrides do NOT disable — makes the engine's
//    `git add` fail fast instead of hanging the cell forever, with the
//    session lock still released afterwards. Round 16b: the timeout kill is a
//    CONFIRMED TREE KILL now — the filter descendant (a real OS process whose
//    pid the test captures via a pidfile) must be verifiably gone before
//    cleanup, not merely outlived by luck (the old `sleep 8` version's
//    descendant died on its own mid-cleanup, so the sandbox rm sometimes
//    failed with EPERM and sometimes didn't).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  runEngine,
  sessionListJson,
} from '../../helpers/backend-harness.js';
import { trackPid, probePid, stopTrackedPid } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// rmSync can transiently EPERM/ENOTEMPTY on Windows while a just-killed git
// child (its filter sh grandchild) still holds a cwd handle. Retry before
// giving up.
async function cleanup(sb) {
  for (let i = 0; i < 20; i++) {
    try {
      sb.cleanup();
      return;
    } catch {
      if (i === 19) throw new Error('sandbox cleanup kept failing');
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

function gitIn(sb, args, env = {}) {
  return spawnSync('git', args, {
    encoding: 'utf8',
    cwd: sb.dir,
    windowsHide: true,
    env: { ...process.env, ...env },
  });
}

describe('agent-tree runtime: round 16 P3 polish', { timeout: 900000 }, () => {
  it('refuses a session name colliding case-insensitively with an existing one; distinct names still work', async () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: '' }).status, 0);
      // Birth itself already created `main` — a case-variant is now refused.
      const clash = runEngine(sb.dir, ['session', 'new', 'a', 'Main'], { stdin: '' });
      assert.equal(clash.status, 1);
      assert.match(plain(clash.stderr), /collides with existing session "main"/);
      assert.match(plain(clash.stderr), /differ beyond case/);

      const ok = runEngine(sb.dir, ['session', 'new', 'a', 'research'], { stdin: '' });
      assert.equal(ok.status, 0, ok.stderr);
      const clash2 = runEngine(sb.dir, ['session', 'new', 'a', 'RESEARCH'], { stdin: '' });
      assert.equal(clash2.status, 1);
      assert.match(plain(clash2.stderr), /collides with existing session "research"/);

      // Exactly one entry per case-insensitive name, all usable.
      const names = sessionListJson(sb.dir, 'a').map((r) => r.session);
      assert.deepEqual(names.sort(), ['main', 'research']);
    } finally {
      await cleanup(sb);
    }
  });

  it('refuses a contact alias colliding case-insensitively with an existing one', async () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: '' }).status, 0);
      assert.equal(runEngine(sb.dir, ['new', 'b', '--role', 'r'], { stdin: '' }).status, 0);
      const ok = runEngine(sb.dir, ['contacts', 'add', 'a', '--name', 'Peer', '--peer', 'b'], { stdin: '' });
      assert.equal(ok.status, 0, ok.stderr);

      const clash = runEngine(sb.dir, ['contacts', 'add', 'a', '--name', 'peer', '--peer', 'b'], { stdin: '' });
      assert.equal(clash.status, 1);
      assert.match(plain(clash.stderr), /collides with existing alias "Peer"/);

      // Distinct alias still lands; exactly one of the case-variant pair.
      const ok2 = runEngine(sb.dir, ['contacts', 'add', 'a', '--name', 'other', '--peer', 'b'], { stdin: '' });
      assert.equal(ok2.status, 0, ok2.stderr);
      const aliases = JSON.parse(runEngine(sb.dir, ['contacts', 'list', 'a', '--json'], { stdin: '' }).stdout)
        .contacts.map((r) => r.alias);
      assert.deepEqual(aliases.sort(), ['Peer', 'other']);
    } finally {
      await cleanup(sb);
    }
  });

  it('resolves a task needle that only differs in case/shape from the created slug, and resumes the SAME brief', async () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: '' }).status, 0);
      const opened = runEngine(sb.dir, ['send', 'a', '--task', 'Some-Name'], { stdin: 'brief body' });
      assert.equal(opened.status, 0, opened.stderr);
      const tasksDir = join(sb.agentsRoot, 'a', 'tasks');
      const briefs = readdirSync(tasksDir).filter((f) => f.endsWith('.md'));
      assert.equal(briefs.length, 1);
      assert.match(briefs[0], /-some-name\.md$/);
      const briefName = briefs[0];

      // Identical casing as typed at creation — used to die "no open brief
      // ... matches \"Some-Name\"".
      const resumed = runEngine(sb.dir, ['send', 'a', '--task-resume', 'Some-Name'], { stdin: 'round two' });
      assert.equal(resumed.status, 0, resumed.stderr);
      assert.deepEqual(readdirSync(tasksDir).filter((f) => f.endsWith('.md')), [briefName]);

      // task done with the same casing closes exactly that brief.
      const done = runEngine(sb.dir, ['task', 'done', 'a', 'Some-Name'], { stdin: 'the report' });
      assert.equal(done.status, 0, done.stderr);
      assert.ok(!existsSync(join(tasksDir, briefName)));
      assert.ok(existsSync(join(tasksDir, 'done', briefName)));

      // A fully-normalized needle still resolves (closed brief reported as closed).
      const closed = runEngine(sb.dir, ['task', 'resolve', 'a', 'SOME-NAME'], { stdin: '' });
      assert.equal(closed.status, 2);
      assert.match(plain(closed.stderr), /already-closed brief/);
    } finally {
      await cleanup(sb);
    }
  });

  it('cost flags are per-subcommand: cost and cost unresolved accept --json; cost acknowledge refuses it', async () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: '' }).status, 0);
      const bare = runEngine(sb.dir, ['cost', '--json'], { stdin: '' });
      assert.equal(bare.status, 0, bare.stderr);
      JSON.parse(bare.stdout);

      const ack = runEngine(sb.dir, ['cost', 'acknowledge', 'xyz', '--json'], { stdin: '' });
      assert.equal(ack.status, 1);
      assert.match(plain(ack.stderr), /Unknown flag --json for "cost acknowledge"/);

      const unresolved = runEngine(sb.dir, ['cost', 'unresolved', '--json'], { stdin: '' });
      assert.equal(unresolved.status, 0, unresolved.stderr);
      assert.deepEqual(Object.keys(JSON.parse(unresolved.stdout)).sort(), ['entries', 'schema', 'scope']);

      const unknownSub = runEngine(sb.dir, ['cost', 'bogus'], { stdin: '' });
      assert.equal(unknownSub.status, 1);
      assert.match(plain(unknownSub.stderr), /Allowed: cost, cost unresolved, cost acknowledge/);
    } finally {
      await cleanup(sb);
    }
  });

  it('refuses a birth under a retired parent up front (exit 6); live parents still work', async () => {
    const sb = makeSandbox();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'p', '--role', 'r'], { stdin: '' }).status, 0);
      assert.equal(runEngine(sb.dir, ['retire', 'p']).status, 0);
      const refused = runEngine(sb.dir, ['new', 'p/child', '--role', 'r'], { stdin: '' });
      assert.equal(refused.status, 6);
      assert.match(plain(refused.stderr), /parent "p" is retired/);
      assert.ok(!existsSync(join(sb.agentsRoot, 'p', 'child', 'passport.json')), 'no child must be born');

      const live = runEngine(sb.dir, ['new', 'q', '--role', 'r'], { stdin: '' });
      assert.equal(live.status, 0, live.stderr);
      const child = runEngine(sb.dir, ['new', 'q/c', '--role', 'r'], { stdin: '' });
      assert.equal(child.status, 0, child.stderr);
    } finally {
      await cleanup(sb);
    }
  });

  it('gitCell skips a repo-configured pre-commit hook via -c core.hooksPath= (probe proves the hook really fires)', async () => {
    const sb = makeSandbox({ gitRepo: true });
    try {
      const hooksDir = join(sb.dir, 'hooks');
      mkdirSync(hooksDir, { recursive: true });
      const hook = join(hooksDir, 'pre-commit');
      writeFileSync(hook, '#!/bin/sh\necho HOOK-FIRED >&2\nsleep 30\nexit 1\n');
      chmodSync(hook, 0o755);
      const env = {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.hooksPath',
        GIT_CONFIG_VALUE_0: hooksDir,
      };

      const t0 = Date.now();
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: '', env });
      const dt = Date.now() - t0;
      assert.equal(birth.status, 0, birth.stderr);
      // The hook sleeps 30s before failing — any hook run would blow past this.
      assert.ok(dt < 20000, `birth took ${dt}ms — hook was NOT skipped`);

      const cell = join(sb.agentsRoot, 'a');
      const log = gitIn(sb, ['-C', cell, 'log', '--oneline'], env);
      assert.equal(log.status, 0, log.stderr);
      assert.match(log.stdout, /birth: initial charter/);

      // Vacuity probe: the SAME commit with the hook active fails through the
      // hook — proving the engine's fast commit above really skipped it.
      const probe = gitIn(sb, ['-C', cell, '-c', 'user.name=probe', '-c', 'user.email=probe@example.invalid', 'commit', '--allow-empty', '-m', 'hook-probe'], env);
      assert.notEqual(probe.status, 0);
      assert.match(probe.stderr, /HOOK-FIRED/);
      assert.ok(!gitIn(sb, ['-C', cell, 'log', '--oneline'], env).stdout.includes('hook-probe'));
    } finally {
      await cleanup(sb);
    }
  });

  it('gitCell fails fast past AT_GIT_TIMEOUT_MS on a slow clean filter, and the filter process is CONFIRMED dead before cleanup (no leaked descendant)', async () => {
    const sb = makeSandbox({ gitRepo: true });
    const pidfile = join(sb.dir, 'filter-pid.txt');
    let filterPid = null;
    let filterRef = null;
    const filterRefs = [];
    try {
      // A slow clean filter on every file: `git add -A` hangs unless the
      // per-invocation timeout kills it. (Hooks/gpgsign overrides do NOT
      // disable filters — this genuinely exercises the timeout.) The filter
      // is a node process — a real grandchild of the engine's git spawn —
      // that records its own pid and then hangs: if the timeout killed only
      // the direct git process (round 16a's shape), that pid is still alive
      // here, holding the sandbox, and cleanup fails after its retries.
      mkdirSync(join(sb.agentsRoot, 'a'), { recursive: true });
      writeFileSync(join(sb.agentsRoot, 'a', '.gitattributes'), '* filter=slow\n');
      const env = {
        AT_GIT_TIMEOUT_MS: '8000',
        PIDFILE: pidfile,
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'filter.slow.clean',
        GIT_CONFIG_VALUE_0: "node -e \"const fs=require('fs');fs.writeFileSync(process.env.PIDFILE,String(process.pid));setTimeout(function(){},90000)\"",
        GIT_CONFIG_KEY_1: 'filter.slow.required',
        GIT_CONFIG_VALUE_1: 'true',
      };

      const t0 = Date.now();
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: '', env });
      const dt = Date.now() - t0;
      for (let i = 0; i < 50 && !filterPid; i++) {
        try { filterPid = Number(readFileSync(pidfile, 'utf8').trim()); } catch { /* filter not scheduled yet */ }
        if (!filterPid) await new Promise((r) => setTimeout(r, 100));
      }
      filterRef = trackPid(filterPid);
      filterRefs.push(filterRef);
      assert.equal(birth.status, 0, birth.stderr); // bookkeeping failure is loud but NOT fatal
      assert.ok(dt < 80000, `birth took ${dt}ms — git was not bounded`);
      // The shared-git wording: the add of the cell path, named with its cell, not the old per-cell init step.
      assert.match(plain(birth.stderr), /commitCell\("a"\): git add -A failed/);
      // Normally CONFIRMED; on a loaded machine taskkill itself can race and
      // report failure even though the target is already gone (runner.js's own
      // comment: "node startup and taskkill latency on a loaded machine").
      // Either wording is accepted here — the REAL guarantee (no leaked
      // descendant) is independently and more strictly proven by the pid
      // liveness poll right below, which stays unrelaxed.
      assert.match(plain(birth.stderr), /killed the whole process tree|kill UNCONFIRMED/);

      // The descendant must be GONE — not merely "the engine returned". The
      // filter hangs for 90s, far longer than the 5s probe below, so a pass
      // here can only mean the tree kill worked, never natural death.
      assert.ok(filterPid, 'filter never wrote its pid — the slow-filter setup did not engage');
      let gone = false;
      let lastProbe = 'alive';
      for (let i = 0; i < 50; i++) {
        ({ lastProbe } = probePid(filterRef));
        if (lastProbe === 'ESRCH') { gone = true; break; }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(gone, `filter descendant pid ${filterPid} is still ${lastProbe} after the engine returned — the timeout killed only the direct git process`);
      filterPid = null;
      rmSync(pidfile, { force: true });

      filterRef = null; // New launch only; the previous ref stays permanently cleared.
      const t1 = Date.now();
      const send = runEngine(sb.dir, ['send', 'a', 'hello'], { stdin: 'body', env });
      const dt2 = Date.now() - t1;
      try { filterPid = Number(readFileSync(pidfile, 'utf8').trim()); } catch { /* filter may not have run */ }
      filterRef = trackPid(filterPid);
      filterRefs.push(filterRef);
      assert.equal(send.status, 0, send.stderr);
      assert.ok(dt2 < 20000, `send took ${dt2}ms — git was not bounded`);

      // Session lock released/handled sanely despite the timed-out git calls.
      const locks = JSON.parse(runEngine(sb.dir, ['locks', 'list', 'a', '--json'], { stdin: '', env }).stdout);
      assert.deepEqual(locks.locks, []);
    } finally {
      if (!filterRef) {
        // Capture only an uncaptured launch; never rediscover a confirmed-dead PID.
        try { filterPid = Number(readFileSync(pidfile, 'utf8').trim()); } catch { /* no fixture pid */ }
        filterRef = trackPid(filterPid);
        filterRefs.push(filterRef);
      }
      const stopped = await Promise.allSettled(filterRefs.map((ref) => stopTrackedPid(ref)));
      const failed = stopped.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
      await cleanup(sb);
    }
  });
});
