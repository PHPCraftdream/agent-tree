// The codex backend against a FAKE codex on a controlled PATH (dev/test/helpers/fake-codex.js): the
// real worker, the real spawn, the real tree kill. The argv that reaches the process, resume and
// fork, the malformed and failed streams, the tree kill and the birth refusals (real engine, sandbox)
// are checked here; the pure mapping rules are in dev/test/unit/backend/codex-units.test.js.
// Run alone: `capc 10 node --test dev/test/process/codex/codex-backend.test.js`. A tree kill signals
// only the grandchild the fixture started (its pid comes from its own pidfile).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as codex from '../../../../skills/agent-new/assets/backends/codex.js';
import { installFakeCodex, fakeCodexEnv } from '../../helpers/fake-codex.js';
import { makeSandbox, runEngine, sessionListJson } from '../../helpers/backend-harness.js';
import { trackPid, probePid, stopTrackedPid } from '../../helpers/process-cleanup.js';

const MODEL = 'gpt-6-luna';
const POLICY = { agent_engine: 'deny', agent_push: 'deny', initiative: 'reactive' };
const ENV_KEYS = ['PATH', 'FAKE_CODEX_MODE', 'FAKE_CODEX_LOG', 'FAKE_CODEX_HOME', 'FAKE_CODEX_PIDFILE', 'FAKE_MARK'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// One temp root per test: a fake codex folder, its session store, and one cell.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'codex-backend-'));
  const fake = installFakeCodex(join(root, 'bin'));
  const cell = join(root, 'project', 'a');
  mkdirSync(cell, { recursive: true });
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, fakeCodexEnv(fake));
  process.env.FAKE_CODEX_LOG = fake.log;
  process.env.FAKE_CODEX_HOME = join(root, 'codex-home');
  return {
    root, fake, cell,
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
  return { cwd: cell, model: MODEL, effort: 'low', systemPrompt: 'test prompt', policy: POLICY, message: 'hello', ...extra };
}

function loggedSpawns(fx) {
  if (!existsSync(fx.fake.log)) return [];
  return readFileSync(fx.fake.log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('a turn through the supervised worker: message on stdin, answer, a UUID session id', () => {
  const fx = fixture();
  try {
    const out = codex.call(turn(fx.cell), {});
    assert.equal(out.isError, false, out.result);
    assert.equal(out.result, 'FAKE: hello');
    assert.match(out.sessionId, UUID);
    assert.equal(out.costAvailable, false, 'codex reports tokens, not a price');
    assert.equal(out.cacheReadTokens, 7);
    const [spawn] = loggedSpawns(fx);
    assert.deepEqual(spawn.argv.slice(0, 3), ['exec', '--json', '--skip-git-repo-check']);
    assert.equal(spawn.argv[spawn.argv.length - 1], '-', 'the prompt is read from stdin');
    assert.equal(spawn.cwd, fx.cell);
  } finally {
    fx.cleanup();
  }
});

test('resume continues the same thread: the id goes back into `exec resume`, the answer recalls the first turn', () => {
  const fx = fixture();
  try {
    const first = codex.call(turn(fx.cell, { message: 'remember heron-7' }), {});
    assert.equal(first.isError, false, first.result);
    const second = codex.call(turn(fx.cell, { message: 'what?', resumeSessionId: first.sessionId }), {});
    assert.equal(second.isError, false, second.result);
    assert.equal(second.sessionId, first.sessionId, 'the id a later wake passes back is unchanged');
    const resumed = loggedSpawns(fx)[1].argv;
    assert.deepEqual(resumed.slice(0, 2), ['exec', 'resume']);
    assert.equal(resumed[resumed.length - 2], first.sessionId);
  } finally {
    fx.cleanup();
  }
});

test('an unknown resume id is refused before any turn: nothing billed (a known zero), no silent new session', () => {
  const fx = fixture();
  try {
    const out = codex.call(turn(fx.cell, { resumeSessionId: '00000000-0000-4000-8000-000000000000' }), {});
    assert.equal(out.isError, true);
    assert.equal(out.costUsd, 0);
    assert.equal(out.costAvailable, true);
    assert.equal(out.sessionId, undefined, 'no new session id was invented');
    assert.match(out.result, /before any turn started/);
    assert.match(out.result, /no rollout found/);
  } finally {
    fx.cleanup();
  }
});

test('fork: `exec fork` returns a NEW thread id; the source is not the returned session', () => {
  const fx = fixture();
  try {
    const first = codex.call(turn(fx.cell), {});
    const forked = codex.call(turn(fx.cell, { message: 'branch', resumeSessionId: first.sessionId, fork: true }), {});
    assert.equal(forked.isError, false, forked.result);
    assert.match(forked.sessionId, UUID);
    assert.notEqual(forked.sessionId, first.sessionId);
    assert.equal(loggedSpawns(fx)[1].argv[1], 'fork');
  } finally {
    fx.cleanup();
  }
});

test('agent_push=allow puts network_access=true on the spawn; the default keeps it false', () => {
  const fx = fixture();
  try {
    codex.call(turn(fx.cell, { policy: { ...POLICY, agent_push: 'allow' } }), {});
    codex.call(turn(fx.cell), {});
    const [on, off] = loggedSpawns(fx);
    assert.ok(on.argv.includes('sandbox_workspace_write.network_access=true'));
    assert.ok(off.argv.includes('sandbox_workspace_write.network_access=false'));
  } finally {
    fx.cleanup();
  }
});

test('the system prompt reaches the process as one developer_instructions value: <>, quotes and dashes intact', () => {
  const fx = fixture();
  try {
    const prompt = 'You are "quoted" — a node. Ask: ASK(<name>): <question> & more.';
    const out = codex.call(turn(fx.cell, { systemPrompt: prompt }), {});
    assert.equal(out.isError, false, out.result);
    const argv = loggedSpawns(fx)[0].argv;
    assert.ok(argv.includes(`developer_instructions=${prompt}`), JSON.stringify(argv));
  } finally {
    fx.cleanup();
  }
});

test('a failed turn (turn.failed) and malformed stdout are failed turns, never successes', () => {
  const fx = fixture();
  try {
    process.env.FAKE_CODEX_MODE = 'failed';
    const failed = codex.call(turn(fx.cell), {});
    assert.equal(failed.isError, true);
    assert.match(failed.result, /model_not_found/);
    assert.equal(failed.costAvailable, false);
    process.env.FAKE_CODEX_MODE = 'malformed';
    const bad = codex.call(turn(fx.cell), {});
    assert.equal(bad.isError, true);
    assert.match(bad.result, /not understood/);
    assert.equal(bad.sessionId, undefined);
    assert.equal(bad.orphanPossible, undefined);
  } finally {
    fx.cleanup();
  }
});

test('a turn that ends without usage is an unknown-cost failure, not a success', () => {
  const fx = fixture();
  try {
    process.env.FAKE_CODEX_MODE = 'no-usage';
    const out = codex.call(turn(fx.cell), {});
    assert.equal(out.isError, true);
    assert.equal(out.costAvailable, false);
  } finally {
    fx.cleanup();
  }
});

test('an abnormal exit after a turn began is a failed call with unknown cost, not launchFailed', () => {
  const fx = fixture();
  try {
    process.env.FAKE_CODEX_MODE = 'abnormal';
    const out = codex.call(turn(fx.cell), {});
    assert.equal(out.isError, true);
    assert.equal(out.launchFailed, undefined);
    assert.equal(out.costAvailable, false);
    assert.match(out.result, /exited abnormally \(status=3/);
  } finally {
    fx.cleanup();
  }
});

test('a missing codex on PATH is launchFailed: nothing ran', () => {
  const fx = fixture();
  try {
    process.env.PATH = join(fx.root, 'empty');
    mkdirSync(join(fx.root, 'empty'));
    const out = codex.call(turn(fx.cell), {});
    assert.equal(out.launchFailed, true);
    assert.equal(out.isError, true);
    assert.equal(loggedSpawns(fx).length, 0, 'nothing ran');
  } finally {
    fx.cleanup();
  }
});

test('timeout kills the whole tree: the grandchild is gone and the kill is confirmed', { timeout: 90000 }, async () => {
  const fx = fixture();
  const pidfile = join(fx.root, 'grandchild.pid');
  let ref = null;
  try {
    process.env.FAKE_CODEX_MODE = 'hang';
    process.env.FAKE_CODEX_PIDFILE = pidfile;
    const out = codex.call(turn(fx.cell, { backendOpts: { timeout: '3s' } }), {});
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

test('the agent environment (env option) reaches the codex process', () => {
  const fx = fixture();
  try {
    process.env.FAKE_CODEX_MODE = 'env';
    const out = codex.call(turn(fx.cell, { env: { FAKE_MARK: 'agent-env-42' } }), {});
    assert.equal(out.isError, false, out.result);
    assert.equal(out.result, 'ENV: agent-env-42');
  } finally {
    fx.cleanup();
  }
});

// ---- birth and session new (real engine, sandbox, fake codex) ----
const BIRTH_MODEL = 'gpt-6-luna';
const ACK_FLAG = '--backend-opt';
const ACK_VALUE = 'policy-unenforced=ack';

function birthFixture() {
  const sb = makeSandbox();
  const fakeRoot = mkdtempSync(join(tmpdir(), 'codex-birth-fake-'));
  const fake = installFakeCodex(join(fakeRoot, 'bin'));
  return {
    sb, fake,
    env: { ...fakeCodexEnv(fake), FAKE_CODEX_LOG: fake.log, FAKE_CODEX_HOME: join(fakeRoot, 'codex-home') },
    cleanup() {
      sb.cleanup();
      rmSync(fakeRoot, { recursive: true, force: true });
    },
  };
}

test('new --backend codex without the ack is refused before any node or billed work', { timeout: 120000 }, () => {
  const fx = birthFixture();
  try {
    const r = runEngine(fx.sb.dir, ['new', 'a', '--role', 'r', '--backend', 'codex', '--model', BIRTH_MODEL], { stdin: 'brief', env: fx.env });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /cannot enforce the restrictive tree policy agent_engine=deny, agent_push=deny: /);
    assert.match(r.stderr, /--backend-opt policy-unenforced=ack/);
    assert.equal(existsSync(join(fx.sb.agentsRoot, '_meta', 'a')), false, 'no passport was written');
    assert.equal(existsSync(fx.fake.log), false, 'codex was never run');
  } finally {
    fx.cleanup();
  }
});

test('new --backend codex with the ack: born on codex, and session list shows the backend and the ack', { timeout: 120000 }, () => {
  const fx = birthFixture();
  try {
    const born = runEngine(fx.sb.dir, ['new', 'a', '--role', 'r', '--backend', 'codex', '--model', BIRTH_MODEL, ACK_FLAG, ACK_VALUE], { stdin: 'brief', env: fx.env });
    assert.equal(born.status, 0, born.stderr);
    const row = sessionListJson(fx.sb.dir, 'a').find((r) => r.session === 'main');
    assert.equal(row.backend, 'codex');
    assert.deepEqual(row.backend_opts, { 'policy-unenforced': 'ack' });
  } finally {
    fx.cleanup();
  }
});

test('a policy the codex adapter cannot honor is refused at birth: agent_engine=allow, nothing created', { timeout: 120000 }, () => {
  const fx = birthFixture();
  try {
    const r = runEngine(fx.sb.dir, ['new', 'a', '--role', 'r', '--backend', 'codex', '--model', BIRTH_MODEL, '--policy', 'agent_engine=allow', ACK_FLAG, ACK_VALUE], { stdin: 'brief', env: fx.env });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /does not honor tree policy agent_engine=allow/);
    assert.equal(existsSync(join(fx.sb.agentsRoot, '_meta', 'a')), false);
    assert.equal(existsSync(fx.fake.log), false);
  } finally {
    fx.cleanup();
  }
});

test('session new --backend codex: refused without the ack, created with it', { timeout: 120000 }, () => {
  const fx = birthFixture();
  try {
    assert.equal(runEngine(fx.sb.dir, ['new', 'a', '--role', 'r', '--backend', 'codex', '--model', BIRTH_MODEL, ACK_FLAG, ACK_VALUE], { stdin: 'brief', env: fx.env }).status, 0);
    const refused = runEngine(fx.sb.dir, ['session', 'new', 'a', 's2', '--backend', 'codex'], { stdin: 'hello', env: fx.env });
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /cannot enforce the restrictive tree policy/);
    assert.equal(sessionListJson(fx.sb.dir, 'a').some((r) => r.session === 's2'), false, 'no session was created');
    const created = runEngine(fx.sb.dir, ['session', 'new', 'a', 's2', '--backend', 'codex', ACK_FLAG, ACK_VALUE], { stdin: 'hello', env: fx.env });
    assert.equal(created.status, 0, created.stderr);
  } finally {
    fx.cleanup();
  }
});
