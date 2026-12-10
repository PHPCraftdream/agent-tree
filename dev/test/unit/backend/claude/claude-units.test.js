// Seam-injection coverage for the split claude backend
// (skills/agent-new/assets/backends/claude.js entry + backends/claude/* modules).
// Every case drives the REAL modules — through call()'s round-18 `inject` seam
// or direct module imports — and never spawns a real claude CLI or any child
// process at all. The scenario set is adapted from the old
// dev/test/unit/interface/backend.test.js, which exercised the pre-split
// 237-line backend through its since-removed setSpawnSyncForTests seam.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import * as claude from '../../../../../skills/agent-new/assets/backends/claude.js';
import { quoteArg, assertSingleLineArgs, sameAbsPath, sleepSync } from '../../../../../skills/agent-new/assets/backends/shared/argv.js';

const base = {
  cwd: 'cell', addDir: 'project', agentsRootAbs: 'project/.agents',
  model: 'test-model', effort: 'low', systemPrompt: 'test prompt', message: 'hello',
};

// A call()-level fake of runViaWorker plus the recorded backoff sleeps. The
// inject bag is forwarded VERBATIM to runViaWorker, so the fake sees it as its
// third argument. `resultFn(n)` receives the 1-based call number.
function makeFake(resultFn, overrides = {}) {
  const calls = [];
  const sleeps = [];
  const inject = {
    runViaWorker: (cmd, opts, inject) => { calls.push({ cmd, opts }); return resultFn(calls.length); },
    sleep: (ms) => sleeps.push(ms),
    findClaudeExecutable: () => 'CLAUDE-EXE',
    platform: 'linux',
    ...overrides,
  };
  return { inject, calls, sleeps };
}

const envelope = (payload, extra = {}) => ({ status: 0, signal: null, stdout: JSON.stringify(payload), stderr: '', ...extra });

test('entry surface: name, permissionModel, and the full export set', () => {
  assert.equal(claude.name, 'claude');
  assert.equal(claude.permissionModel, 'path-scoped');
  for (const key of ['call', 'findClaudeExecutable', 'buildWorkerSrcForTests', 'runViaWorkerForTests', 'validateOpts', 'timeoutMs']) {
    assert.equal(typeof claude[key], 'function', `export ${key} must be a function`);
  }
});

test('timeout parsing and validation: units, bare-number minutes, and the error ladder', () => {
  assert.equal(claude.timeoutMs(), 1200000);
  assert.equal(claude.timeoutMs({ timeout: '2s' }), 2000);
  assert.equal(claude.timeoutMs({ timeout: 3 }), 180000); // bare number = minutes
  assert.equal(claude.timeoutMs({ timeout: '1.5m' }), 90000);
  assert.doesNotThrow(() => claude.validateOpts({ timeout: '2s' }));
  assert.throws(() => claude.validateOpts({ typo: 'x' }), /unknown --backend-opt/);
  assert.throws(() => claude.timeoutMs({ timeout: 'bad' }), /invalid --backend-opt/);
  assert.throws(() => claude.timeoutMs({ timeout: '0s' }), /greater than zero/);
  // '999999999999h' computes to 3.6e18 ms — huge but FINITE — so it trips the
  // 24h practical-maximum guard, not the finite guard. (opts.js's own comment
  // claims this literal overflows to Infinity; it does not.)
  assert.throws(() => claude.timeoutMs({ timeout: '999999999999h' }), /practical maximum of 24h/);
  // Only a value whose ms product overflows the double range (~1.8e308) hits
  // the finite-duration guard: 9e309h × 3600000 = Infinity.
  assert.throws(() => claude.timeoutMs({ timeout: `${'9'.repeat(309)}h` }), /finite duration greater than zero/);
  assert.throws(() => claude.timeoutMs({ timeout: '25h' }), /practical maximum of 24h/);
  assert.throws(() => claude.validateOpts({ timeout: '25h' }), /practical maximum of 24h/);
});

test('quoteArg: POSIX single quotes (embedded apostrophe, literal %)', () => {
  assert.equal(quoteArg('plain', 'linux'), "'plain'");
  assert.equal(quoteArg('a b', 'linux'), "'a b'");
  assert.equal(quoteArg("it's", 'linux'), `'it'\\''s'`);
  assert.equal(quoteArg('x%y', 'linux'), "'x%y'"); // POSIX gives % no meaning — no throw
});

test('quoteArg win32: standard argv quoting, metachars neutralized, % refused', () => {
  assert.equal(quoteArg('a b', 'win32'), '"a b"');
  assert.equal(quoteArg('say "hi"', 'win32'), '"say \\"hi\\""');
  // trailing backslash must be doubled, or it escapes the closing quote and
  // merges argv entries (the argv-merge regression)
  assert.equal(quoteArg('C:\\x\\', 'win32'), '"C:\\x\\\\"');
  assert.equal(quoteArg('a&b', 'win32'), '"a&b"'); // metachar neutralized by quoting
  assert.throws(() => quoteArg('x%y', 'win32'), /contains "%"/);
});

test('quoteArg default platform quotes on this machine', () => {
  const q = quoteArg('a b');
  assert.ok(
    (q.startsWith('"') && q.endsWith('"')) || (q.startsWith("'") && q.endsWith("'")),
    `default-platform quoteArg must return a quoted string, got ${JSON.stringify(q)}`,
  );
});

test('argv helpers: newline guard, abs-path comparison, sleepSync(0)', () => {
  assert.doesNotThrow(() => assertSingleLineArgs(['ok']));
  assert.throws(() => assertSingleLineArgs(['bad\nline']), /contains a newline/);
  assert.equal(sameAbsPath('C:/A', 'c:/a', 'win32'), true);
  assert.equal(sameAbsPath('/a', '/A', 'linux'), false);
  assert.doesNotThrow(() => sleepSync(0));
});

test('findClaudeExecutable (win32 branch, any OS): PATHEXT order via injected deps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-resolve-inject-'));
  try {
    writeFileSync(join(dir, 'claude.cmd'), '', { mode: 0o755 }); // X_OK is checked on the real fs
    writeFileSync(join(dir, 'claude.exe'), '', { mode: 0o755 });
    const deps = { env: { PATH: dir, PATHEXT: '.com;.exe;.bat;.cmd' }, cwd: join(dir, '..'), platform: 'win32' };
    let r = claude.findClaudeExecutable(deps);
    // The resolver returns the PATHEXT spelling verbatim ('claude.EXE' when
    // PATHEXT lists '.EXE'); compare case-insensitively.
    assert.equal(r.toLowerCase(), join(dir, 'claude.exe').toLowerCase()); // EXE before CMD per PATHEXT
    assert.equal(isAbsolute(r), true);
    rmSync(join(dir, 'claude.exe'));
    r = claude.findClaudeExecutable(deps);
    assert.equal(r.toLowerCase(), join(dir, 'claude.cmd').toLowerCase());
    assert.equal(isAbsolute(r), true);
    rmSync(join(dir, 'claude.cmd'));
    assert.equal(claude.findClaudeExecutable(deps), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('findClaudeExecutable: a cwd PATH entry is skipped on any OS (the cwd-hijack refusal)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-resolve-cwd-'));
  try {
    writeFileSync(join(dir, 'claude.exe'), '');
    const r = claude.findClaudeExecutable({
      env: { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      cwd: dir, // same resolved absolute path as the PATH entry
      platform: 'win32',
    });
    assert.equal(r, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('findClaudeExecutable: POSIX executable check (accessSync X_OK is OS-real)', { skip: process.platform !== 'linux' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-resolve-posix-'));
  try {
    writeFileSync(join(dir, 'claude'), '');
    const deps = { env: { PATH: dir }, cwd: join(dir, '..'), platform: 'linux' };
    assert.equal(claude.findClaudeExecutable(deps), null); // 0o644: not X_OK
    chmodSync(join(dir, 'claude'), 0o755);
    const r = claude.findClaudeExecutable(deps);
    assert.equal(r, join(dir, 'claude'));
    assert.equal(isAbsolute(r), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('call maps a successful JSON envelope and forwards resume/fork/model arguments', () => {
  const ok = envelope({ is_error: false, result: 'ok', session_id: 'session-2', total_cost_usd: 0.25, usage: { cache_read_input_tokens: 3 } });
  const { inject, calls, sleeps } = makeFake(() => ok);
  const out = claude.call({ ...base, resumeSessionId: 'session-1', fork: true, backendOpts: { timeout: '5s' } }, inject);
  assert.deepEqual(out, { isError: false, result: 'ok', sessionId: 'session-2', costUsd: 0.25, costAvailable: true, cacheReadTokens: 3 });
  assert.equal(calls.length, 1);
  // Each arg is quoted INDIVIDUALLY (POSIX inject platform here), so flag and
  // value are adjacent quoted tokens, not one space-joined run.
  assert.match(calls[0].cmd, /'--resume' 'session-1'/);
  assert.match(calls[0].cmd, /--fork-session/);
  assert.match(calls[0].cmd, /'--model' 'test-model'/);
  assert.equal(calls[0].opts.cwd, 'cell');
  assert.equal(calls[0].opts.input, 'hello');
  assert.equal(calls[0].opts.timeout, 5000);
  assert.deepEqual(sleeps, []); // sleep never called on success
});

test('success with total_cost_usd 0 distinguishes a reported zero (costAvailable true)', () => {
  const { inject } = makeFake(() => envelope({ is_error: false, result: 'no id', total_cost_usd: 0, usage: {} }));
  const out = claude.call(base, inject);
  assert.match(out.result, /no id/);
  assert.equal(out.costUsd, 0);
  assert.equal(out.costAvailable, true);
});

test('is_error payloads book their cost when priced and stay unknown-cost when not', () => {
  const priced = makeFake(() => envelope({ is_error: true, result: 'failed', total_cost_usd: 0.25 }));
  const a = claude.call(base, priced.inject);
  assert.equal(a.isError, true);
  assert.equal(a.result, 'failed');
  assert.equal(a.costUsd, 0.25);
  assert.equal(a.costAvailable, true);
  const unpriced = makeFake(() => envelope({ is_error: true, result: 'failed' }));
  const b = claude.call(base, unpriced.inject);
  assert.equal(b.isError, true);
  assert.equal(b.costUsd, 0);
  assert.equal(b.costAvailable, false);
});

test('malformed stdout is reported as an unparseable JSON response', () => {
  const { inject } = makeFake(() => ({ status: 0, signal: null, stdout: 'not-json', stderr: 'warning' }));
  assert.match(claude.call(base, inject).result, /Could not parse JSON/);
});

test('an abnormal exit (nonzero status) is never parsed as success', () => {
  const { inject } = makeFake(() => ({ status: 2, signal: null, stdout: '{', stderr: 'bad' }));
  assert.match(claude.call(base, inject).result, /exited abnormally/);
});

test('launch failure (ENOENT) is launchFailed: never started, not orphan-possible, no retry', () => {
  const { inject, calls } = makeFake(() => ({ status: null, signal: null, error: Object.assign(new Error('missing'), { code: 'ENOENT' }) }));
  const out = claude.call(base, inject);
  assert.equal(out.isError, true);
  assert.equal(out.launchFailed, true);
  assert.match(out.result, /never started/);
  assert.equal(out.orphanPossible, undefined);
  assert.equal(calls.length, 1);
});

test('a killed call (SIGTERM/ETIMEDOUT) ran: launchFailed false with the configured timeout echoed', () => {
  const { inject } = makeFake(() => ({ status: null, signal: 'SIGTERM', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }));
  const out = claude.call({ ...base, backendOpts: { timeout: '45s' } }, inject);
  assert.equal(out.isError, true);
  assert.equal(out.launchFailed, false);
  assert.match(out.result, /RAN and then died/);
  assert.match(out.result, /--backend-opt timeout=45s/);
  assert.equal(out.orphanPossible, undefined);
});

test('a killConfirmed result yields the contract typed orphanPossible:false', () => {
  const { inject } = makeFake(() => ({ status: null, signal: 'SIGTERM', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), killConfirmed: true }));
  const out = claude.call({ ...base, backendOpts: { timeout: '45s' } }, inject);
  assert.equal(out.isError, true);
  assert.equal(out.orphanPossible, false);
});

test('launch-only failures retry exactly three times with 500/1000/2000 backoff', () => {
  const { inject, calls, sleeps } = makeFake(() => ({ status: null, signal: null, error: Object.assign(new Error('busy'), { code: 'EAGAIN' }) }));
  const out = claude.call(base, inject);
  assert.equal(out.launchFailed, true);
  assert.equal(calls.length, 4); // 1 initial + 3 retries
  assert.deepEqual(sleeps, [500, 1000, 2000]);
});

test('a retry that turns into a lost worker returns the orphanPossible verdict', () => {
  const lost = { status: null, signal: 'SIGTERM', error: Object.assign(new Error('worker lost'), { code: 'EWORKERLOST' }), orphanPossible: true };
  const { inject, calls } = makeFake((n) => (n === 1
    ? { status: null, signal: null, error: Object.assign(new Error('busy'), { code: 'EAGAIN' }) }
    : lost));
  const out = claude.call(base, inject);
  assert.equal(out.isError, true);
  assert.equal(out.orphanPossible, true);
  assert.match(out.result, /supervision of it was lost/);
  assert.ok(out.result.includes('EWORKERLOST'));
  assert.equal(out.launchFailed, undefined);
  assert.equal(calls.length, 2); // one retry, then the verdict
});

test('an immediate orphanPossible result is returned without any retry', () => {
  const lost = { status: null, signal: 'SIGTERM', error: Object.assign(new Error('worker lost'), { code: 'EWORKERLOST' }), orphanPossible: true };
  const { inject, calls } = makeFake(() => lost);
  const out = claude.call(base, inject);
  assert.equal(out.orphanPossible, true);
  assert.equal(calls.length, 1); // never retried — the two-spawns-one-session race
});

test('arg guards: win32 rejects "%" before any spawn; POSIX accepts it', () => {
  const win = makeFake(() => { throw new Error('runViaWorker must not be called'); }, { platform: 'win32' });
  assert.throws(() => claude.call({ ...base, model: 'bad%model' }, win.inject), /contains "%"/);
  assert.equal(win.calls.length, 0);
  const nix = makeFake(() => envelope({ is_error: false, result: 'ok' }), { platform: 'linux' });
  const out = claude.call({ ...base, model: 'bad%model' }, nix.inject);
  assert.equal(out.isError, false);
  assert.equal(nix.calls.length, 1);
});

test('arg guards: a newline in systemPrompt is rejected before any spawn', () => {
  const f = makeFake(() => envelope({ is_error: false, result: 'ok' }));
  assert.throws(() => claude.call({ ...base, systemPrompt: 'line\nbreak' }, f.inject), /contains a newline/);
  assert.equal(f.calls.length, 0);
});

test('missing binary is a pre-spawn launchFailed verdict on both platforms', () => {
  const nix = makeFake(() => { throw new Error('runViaWorker must not be called'); }, { findClaudeExecutable: () => null, platform: 'linux' });
  const a = claude.call(base, nix.inject);
  assert.equal(a.isError, true);
  assert.equal(a.launchFailed, true);
  assert.match(a.result, /claude binary not found/);
  assert.equal(nix.calls.length, 0);
  const win = makeFake(() => { throw new Error('runViaWorker must not be called'); }, { findClaudeExecutable: () => null, platform: 'win32' });
  const b = claude.call(base, win.inject);
  assert.equal(b.launchFailed, true);
  assert.ok(b.result.includes('claude.com/.exe/.bat/.cmd'));
  assert.equal(win.calls.length, 0);
});

test('AGENT_TREE_DEBUG logs the cwd and the full cmd before spawning', () => {
  const oldDebug = process.env.AGENT_TREE_DEBUG;
  const oldError = console.error;
  const captured = [];
  process.env.AGENT_TREE_DEBUG = '1';
  console.error = (line) => captured.push(String(line));
  const { inject } = makeFake(() => envelope({ is_error: false, result: 'ok' }));
  try {
    const out = claude.call(base, inject);
    assert.equal(out.isError, false);
    assert.ok(captured.some((l) => l.startsWith('DEBUG cwd=')), `no DEBUG cwd= line in ${JSON.stringify(captured)}`);
    assert.ok(captured.some((l) => l.startsWith('DEBUG cmd=')), `no DEBUG cmd= line in ${JSON.stringify(captured)}`);
  } finally {
    console.error = oldError;
    if (oldDebug === undefined) delete process.env.AGENT_TREE_DEBUG; else process.env.AGENT_TREE_DEBUG = oldDebug;
  }
});

test('buildWorkerSrcForTests embeds the fixed taskkill path and drops the hardcoded literal', () => {
  const src = claude.buildWorkerSrcForTests('C:\\fixed dir\\taskkill.exe');
  assert.ok(src.includes('C:/fixed dir/taskkill.exe'), 'the fixed path must appear forward-slashed');
  assert.ok(src.includes('function resolveTaskkillPath'));
  // The test variant replaces the prod resolve lines wholesale — the hardcoded
  // System32 literal must be gone (it is the ONLY thing tests vary).
  assert.ok(!src.includes('C:/Windows/System32/taskkill.exe'));
});
