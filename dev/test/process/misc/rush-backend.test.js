// The rush backend against a FAKE rush on a controlled PATH (dev/test/helpers/fake-rush.js):
// the real worker, the real spawn, the real tree kill. Continuity, cost, exit_reason, malformed
// output, the environment and a timeout that must kill the grandchild are checked here; the
// argv and mapping rules are in dev/test/unit/backend/rush-units.test.js.
// The birth and session new refusals (policy-unenforced=ack) run the real engine in a sandbox.
// Run alone: `capc 10 node --test dev/test/process/misc/rush-backend.test.js`. Fixtures signal
// only the grandchild they started (its pid comes from their own pidfile).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import * as rush from '../../../../skills/agent-new/assets/backends/rush.js';
import { resetModelCache } from '../../../../skills/agent-new/assets/backends/rush/call.js';
import { installFakeRush, fakeRushEnv } from '../../helpers/fake-rush.js';
import { makeSandbox, runEngine, sessionListJson } from '../../helpers/backend-harness.js';
import { trackPid, probePid, stopTrackedPid } from '../../helpers/process-cleanup.js';

const MODEL = 'openai-codex/gpt-6-luna';
const POLICY = { agent_engine: 'deny', agent_push: 'deny', initiative: 'reactive' };
const ENV_KEYS = ['PATH', 'ComSpec', 'FAKE_RUSH_MODE', 'FAKE_RUSH_COST', 'FAKE_RUSH_LOG', 'FAKE_RUSH_PIDFILE', 'FAKE_RUSH_MODELS', 'FAKE_MARK'];

// One temp root per test: a fake rush folder, and two cells (plain folders, like the engine's).
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'rush-backend-'));
  const fake = installFakeRush(join(root, 'bin'));
  const cellA = join(root, 'project', 'a');
  const cellB = join(root, 'project', 'b');
  mkdirSync(cellA, { recursive: true });
  mkdirSync(cellB, { recursive: true });
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, fakeRushEnv(fake));
  process.env.FAKE_RUSH_LOG = fake.log;
  resetModelCache();
  return {
    root, fake, cellA, cellB,
    cleanup() {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function turn(cell, extra = {}) {
  return {
    cwd: cell, model: MODEL, effort: 'low', systemPrompt: 'test prompt', policy: POLICY,
    message: 'hello', ...extra,
  };
}

function loggedRuns(fx) {
  if (!existsSync(fx.fake.log)) return [];
  return readFileSync(fx.fake.log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('a turn through the supervised worker: message on stdin, answer, and a session id that resumes', () => {
  const fx = fixture();
  try {
    const first = rush.call(turn(fx.cellA), {});
    assert.equal(first.isError, false, first.result);
    assert.equal(first.result, 'FAKE: hello');
    assert.match(first.sessionId, /^at-/);
    assert.equal(first.costAvailable, false, 'zero cost is not trusted');
    assert.equal(first.cacheReadTokens, 7);
    const second = rush.call(turn(fx.cellA, { message: 'again', resumeSessionId: first.sessionId }), {});
    assert.equal(second.isError, false, second.result);
    assert.equal(second.result, 'FAKE: again');
    assert.equal(second.sessionId, first.sessionId, 'the id a later wake passes back is unchanged');
    const runs = loggedRuns(fx).filter((a) => a[0] === 'run');
    assert.equal(runs.length, 2);
    assert.equal(runs[1][runs[1].indexOf('--session') + 1], first.sessionId);
    assert.equal(runs[0][runs[0].indexOf('--data-dir') + 1], join(fx.cellA, '.rush'));
  } finally {
    fx.cleanup();
  }
});

test('continuity across cells: a session of cell A is not found from cell B, and no turn is sent', () => {
  const fx = fixture();
  try {
    const first = rush.call(turn(fx.cellA), {});
    assert.equal(first.isError, false, first.result);
    assert.throws(() => rush.call(turn(fx.cellB, { resumeSessionId: first.sessionId }), {}), /continuity lost/);
    const runs = loggedRuns(fx).filter((a) => a[0] === 'run');
    assert.equal(runs.length, 1, 'only the cell-A turn reached rush');
  } finally {
    fx.cleanup();
  }
});

test('cost: a positive reported cost is booked as known; "absent" stays unknown', () => {
  const fx = fixture();
  try {
    process.env.FAKE_RUSH_COST = '0.0421';
    const priced = rush.call(turn(fx.cellA), {});
    assert.equal(priced.costUsd, 0.0421);
    assert.equal(priced.costAvailable, true);
    process.env.FAKE_RUSH_COST = 'absent';
    const absent = rush.call(turn(fx.cellA), {});
    assert.equal(absent.costUsd, undefined);
    assert.equal(absent.costAvailable, false);
  } finally {
    fx.cleanup();
  }
});

test('the environment reaches the rush process unchanged (the engine sends no extra env here)', () => {
  const fx = fixture();
  try {
    process.env.FAKE_RUSH_MODE = 'env';
    process.env.FAKE_MARK = 'mark-42';
    const out = rush.call(turn(fx.cellA), {});
    assert.equal(out.result, 'ENV: mark-42');
  } finally {
    fx.cleanup();
  }
});

test('exit_reason timeout from rush and malformed stdout are failed turns, never orphans', () => {
  const fx = fixture();
  try {
    process.env.FAKE_RUSH_MODE = 'timeout';
    const timed = rush.call(turn(fx.cellA), {});
    assert.equal(timed.isError, true);
    assert.match(timed.result, /exit_reason=timeout/);
    assert.equal(timed.orphanPossible, undefined);
    process.env.FAKE_RUSH_MODE = 'malformed';
    const bad = rush.call(turn(fx.cellA), {});
    assert.equal(bad.isError, true);
    assert.match(bad.result, /Could not parse JSON response/);
    assert.equal(bad.orphanPossible, undefined);
    process.env.FAKE_RUSH_MODE = 'stop';
    const stopped = rush.call(turn(fx.cellA), {});
    assert.equal(stopped.launchFailed, true, 'exit 75 is nothing started');
  } finally {
    fx.cleanup();
  }
});

test('a missing rush on PATH is launchFailed', () => {
  const fx = fixture();
  try {
    process.env.PATH = join(fx.root, 'empty');
    mkdirSync(join(fx.root, 'empty'));
    const out = rush.call(turn(fx.cellA), {});
    assert.equal(out.launchFailed, true);
    assert.equal(out.isError, true);
    assert.equal(loggedRuns(fx).length, 0, 'nothing ran');
  } finally {
    fx.cleanup();
  }
});

test('timeout kills the whole tree: the grandchild is gone and the kill is confirmed', { timeout: 90000 }, async () => {
  const fx = fixture();
  const pidfile = join(fx.root, 'grandchild.pid');
  let ref = null;
  try {
    process.env.FAKE_RUSH_MODE = 'hang';
    process.env.FAKE_RUSH_PIDFILE = pidfile;
    const out = rush.call(turn(fx.cellA, { backendOpts: { timeout: '3s' } }), {});
    const pid = Number(readFileSync(pidfile, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 0, 'the fixture recorded its grandchild');
    ref = trackPid(pid);
    assert.equal(out.isError, true);
    assert.match(out.result, /Killed by the call timeout \(--backend-opt timeout=3s\)/);
    assert.equal(out.orphanPossible, false, 'a confirmed tree kill is the explicit verdict');
    assert.equal(out.launchFailed, undefined);
    // A killed process stays visible to signal 0 until its parent or init reaps it: wait for that.
    for (let i = 0; i < 100 && probePid(ref).alive; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(probePid(ref).alive, false, 'the grandchild did not survive the tree kill');
  } finally {
    // Owned grandchild only: a no-op when the kill worked, the cleanup if it did not.
    if (ref) await stopTrackedPid(ref);
    fx.cleanup();
  }
});

test('the agent environment (env option, agent_engine=allow) reaches the rush process', () => {
  const fx = fixture();
  try {
    process.env.FAKE_RUSH_MODE = 'env';
    const out = rush.call(turn(fx.cellA, { env: { FAKE_MARK: 'agent-env-42' } }), {});
    assert.equal(out.isError, false, out.result);
    assert.equal(out.result, 'ENV: agent-env-42');
  } finally {
    fx.cleanup();
  }
});

test('a model that resolves to a local CLI harness is refused: no turn reaches rush', () => {
  const fx = fixture();
  try {
    assert.throws(() => rush.call(turn(fx.cellA, { model: 'hl' }), {}), /resolves to local-cli\/cli-claude-haiku-5-5, a local CLI harness/);
    const runs = loggedRuns(fx).filter((a) => a[0] === 'run');
    assert.equal(runs.length, 0, 'no run was sent');
    assert.equal(loggedRuns(fx).filter((a) => a[0] === 'models').length, 1, 'only the read-only resolution ran');
  } finally {
    fx.cleanup();
  }
});

test('a model that does not resolve is refused (fail closed), and the probe is not cached as a success', () => {
  const fx = fixture();
  try {
    process.env.FAKE_RUSH_MODELS = 'fail';
    assert.throws(() => rush.call(turn(fx.cellA), {}), /did not resolve with rush models efforts/);
    assert.equal(loggedRuns(fx).filter((a) => a[0] === 'run').length, 0);
    delete process.env.FAKE_RUSH_MODELS;
    const ok = rush.call(turn(fx.cellA), {});
    assert.equal(ok.isError, false, ok.result);
  } finally {
    fx.cleanup();
  }
});

test('the resolution is cached for the process: two turns on one model run rush models once', () => {
  const fx = fixture();
  try {
    assert.equal(rush.call(turn(fx.cellA), {}).isError, false);
    assert.equal(rush.call(turn(fx.cellA, { message: 'again' }), {}).isError, false);
    assert.equal(loggedRuns(fx).filter((a) => a[0] === 'models').length, 1);
    assert.equal(loggedRuns(fx).filter((a) => a[0] === 'run').length, 2);
  } finally {
    fx.cleanup();
  }
});

// ---- birth and session new (real engine, sandbox, fake rush) ----
const BIRTH_MODEL = 'openai-codex/gpt-6-luna';
const ACK_FLAG = '--backend-opt';
const ACK_VALUE = 'policy-unenforced=ack';

function rushEnv(fake) {
  return { ...fakeRushEnv(fake), FAKE_RUSH_LOG: fake.log };
}

function birthFixture() {
  const sb = makeSandbox();
  const fakeRoot = mkdtempSync(join(tmpdir(), 'rush-birth-fake-'));
  const fake = installFakeRush(join(fakeRoot, 'bin'));
  return {
    sb, fake,
    cleanup() {
      sb.cleanup();
      rmSync(fakeRoot, { recursive: true, force: true });
    },
  };
}

test('new --backend rush without the ack is refused before any node or billed work', { timeout: 120000 }, () => {
  const fx = birthFixture();
  try {
    const r = runEngine(fx.sb.dir, ['new', 'a', '--role', 'r', '--backend', 'rush', '--model', BIRTH_MODEL], { stdin: 'brief', env: rushEnv(fx.fake) });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /cannot enforce the restrictive tree policy agent_engine=deny, agent_push=deny: /);
    assert.match(r.stderr, /--backend-opt policy-unenforced=ack/);
    assert.equal(existsSync(join(fx.sb.agentsRoot, '_meta', 'a')), false, 'no passport was written');
    assert.equal(existsSync(fx.fake.log), false, 'rush was never run');
  } finally {
    fx.cleanup();
  }
});

test('new --backend rush with the ack: born, and session list shows the ack with the session', { timeout: 120000 }, () => {
  const fx = birthFixture();
  try {
    const born = runEngine(fx.sb.dir, ['new', 'a', '--role', 'r', '--backend', 'rush', '--model', BIRTH_MODEL, ACK_FLAG, ACK_VALUE], { stdin: 'brief', env: rushEnv(fx.fake) });
    assert.equal(born.status, 0, born.stderr);
    const row = sessionListJson(fx.sb.dir, 'a').find((r) => r.session === 'main');
    assert.equal(row.backend, 'rush');
    assert.deepEqual(row.backend_opts, { 'policy-unenforced': 'ack' });
  } finally {
    fx.cleanup();
  }
});

test('session new --backend rush: refused without the ack, created with it', { timeout: 120000 }, () => {
  const fx = birthFixture();
  try {
    const env = rushEnv(fx.fake);
    assert.equal(runEngine(fx.sb.dir, ['new', 'a', '--role', 'r', '--backend', 'rush', '--model', BIRTH_MODEL, ACK_FLAG, ACK_VALUE], { stdin: 'brief', env }).status, 0);
    const refused = runEngine(fx.sb.dir, ['session', 'new', 'a', 's2', '--backend', 'rush'], { stdin: 'hello', env });
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /cannot enforce the restrictive tree policy/);
    assert.equal(sessionListJson(fx.sb.dir, 'a').some((r) => r.session === 's2'), false, 'no session was created');
    const created = runEngine(fx.sb.dir, ['session', 'new', 'a', 's2', '--backend', 'rush', ACK_FLAG, ACK_VALUE], { stdin: 'hello', env });
    assert.equal(created.status, 0, created.stderr);
    const row = sessionListJson(fx.sb.dir, 'a').find((r) => r.session === 's2');
    assert.deepEqual(row.backend_opts, { 'policy-unenforced': 'ack' });
  } finally {
    fx.cleanup();
  }
});

test('the claude default needs no ack: its enforced keys cover the default policy', { timeout: 120000 }, () => {
  const fx = birthFixture();
  try {
    const born = runEngine(fx.sb.dir, ['new', 'c', '--role', 'r'], { stdin: 'brief' });
    assert.equal(born.status, 0, born.stderr);
    assert.equal(sessionListJson(fx.sb.dir, 'c').find((r) => r.session === 'main').backend, 'claude');
  } finally {
    fx.cleanup();
  }
});

test('a non-ack value of the engine-level option is refused at the command line', { timeout: 120000 }, () => {
  const fx = birthFixture();
  try {
    const r = runEngine(fx.sb.dir, ['new', 'a', '--role', 'r', '--backend', 'rush', '--model', BIRTH_MODEL, ACK_FLAG, 'policy-unenforced=yes'], { stdin: 'brief', env: rushEnv(fx.fake) });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /takes only the value "ack"/);
  } finally {
    fx.cleanup();
  }
});

