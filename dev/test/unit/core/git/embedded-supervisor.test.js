import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { parseEmbedded } from '../../../../scripts/check-embedded-src.js';

const root = process.cwd();
const runner = join(root, 'skills/agent-new/assets/lib/foundation/git/runner.js');
const body = parseEmbedded(readFileSync(runner, 'utf8'), 'GIT_SUPERVISOR_SRC', 'const GIT_SUPERVISOR_SRC = [');

function runSupervisor({ platform = 'win32', cfg = {}, spawnError = null, events = [], taskkill = null, alive = [], writeError = false } = {}) {
  const timers = [];
  const reports = [];
  const kills = [];
  const git = new EventEmitter();
  git.pid = 42;
  git.exitCode = null;
  git.signalCode = null;
  git.stdout = new EventEmitter();
  git.stderr = new EventEmitter();
  git.stdin = new EventEmitter();
  let stdinEnd;
  git.stdin.end = (bytes) => { stdinEnd = bytes; };
  let aliveIndex = 0;
  const fakeProcess = {
    platform,
    pid: 900,
    exitCode: null,
    signalCode: null,
    env: { AT_GIT_SUPERVISOR_CFG: JSON.stringify({ cmd: 'git', args: ['status'], cwd: root, timeout: 5, forceFinishMs: 5, maxBuffer: 1024, ...cfg }) },
    kill(pid, signal) {
      kills.push([pid, signal]);
      if (signal === 0) {
        const answer = alive[aliveIndex++] ?? false;
        if (answer) return;
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      }
    },
    report: { getReport: () => ({ sharedObjects: ['C:/Windows/System32/kernel32.dll'] }) },
    exit(code) { this.exitCode = code; },
  };
  const fs = {
    writeFileSync(path, text) {
      if (writeError) throw new Error('report unavailable');
      reports.push(JSON.parse(text));
    },
    existsSync(path) { return path.endsWith('/taskkill.exe') && taskkill?.exists === true; },
  };
  const child = {
    spawn() { return git; },
    spawnSync() { return taskkill?.result || { status: 0, stdout: '', stderr: '' }; },
  };
  const context = {
    require(name) { if (name === 'node:child_process') return child; if (name === 'node:fs') return fs; throw new Error(name); },
    process: fakeProcess,
    Buffer,
    console,
    setTimeout(fn) { timers.push(fn); return timers.length - 1; },
    clearTimeout() {},
    Atomics: { wait() {} },
    Int32Array,
    SharedArrayBuffer,
  };
  vm.runInNewContext(body, context);
  if (spawnError) git.emit('error', spawnError);
  for (const event of events) {
    if (event.type === 'stdout') git.stdout.emit('data', Buffer.from(event.data));
    if (event.type === 'stderr') git.stderr.emit('data', Buffer.from(event.data));
    if (event.type === 'close') git.emit('close', event.code, event.signal);
    if (event.type === 'timer') timers[event.index ?? 0]?.();
  }
  return { reports, kills, timers, git, stdinEnd, exitCode: fakeProcess.exitCode };
}

test('stdin routing: cfg.stdinB64 decodes to the EXACT bytes on git.stdin.end; plain cfg.stdin is utf8; none means empty EOF', () => {
  const bin = runSupervisor({ cfg: { stdinB64: Buffer.from([0x00, 0xff, 0x61]).toString('base64') }, events: [{ type: 'close', code: 0, signal: null }] });
  assert.ok(Buffer.isBuffer(bin.stdinEnd) && bin.stdinEnd.equals(Buffer.from([0x00, 0xff, 0x61])), 'binary-safe base64 decode');
  const text = runSupervisor({ cfg: { stdin: 'tree lines' }, events: [{ type: 'close', code: 0, signal: null }] });
  assert.ok(Buffer.isBuffer(text.stdinEnd) && text.stdinEnd.equals(Buffer.from('tree lines', 'utf8')));
  assert.equal(runSupervisor({ events: [{ type: 'close', code: 0, signal: null }] }).stdinEnd, undefined);
});

test('embedded supervisor records normal close, spawn error, and output overflow', () => {
  const ok = runSupervisor({ events: [{ type: 'close', code: 0, signal: null }] });
  assert.equal(ok.reports[0].status, 0);
  assert.equal(ok.reports[0].error, null);
  const failed = runSupervisor({ spawnError: Object.assign(new Error('missing git'), { code: 'ENOENT' }) });
  assert.equal(failed.reports[0].error.code, 'ENOENT');
  const overflow = runSupervisor({ cfg: { maxBuffer: 2 }, events: [{ type: 'stdout', data: 'xxx' }, { type: 'close', code: null, signal: 'SIGTERM' }] });
  assert.equal(overflow.reports[0].error.code, 'ENOBUFS');
  assert.equal(overflow.reports[0].killConfirmed, false);
});

test('timeouts force finish and POSIX kills the process group', () => {
  const timeout = runSupervisor({ events: [{ type: 'timer', index: 0 }, { type: 'timer', index: 1 }] });
  assert.equal(timeout.reports[0].error.code, 'ETIMEDOUT');
  assert.equal(timeout.reports[0].killConfirmed, false);
  const posix = runSupervisor({ platform: 'linux', events: [{ type: 'stderr', data: 'xxxx' }, { type: 'close', code: null, signal: 'SIGKILL' }] , cfg: { maxBuffer: 2 } });
  assert.deepEqual(posix.kills[0], [-42, 'SIGKILL']);
  assert.equal(posix.reports[0].killConfirmed, true);
});

test('Windows taskkill confirmation, nonzero status, missing tool, and fallback are fail-safe', () => {
  const confirmed = runSupervisor({ taskkill: { exists: true, result: { status: 0, stdout: '', stderr: '' } }, alive: [false], events: [{ type: 'timer', index: 0 }, { type: 'timer', index: 1 }] });
  assert.equal(confirmed.reports[0].killConfirmed, true);
  const nonzero = runSupervisor({ taskkill: { exists: true, result: { status: 255, stdout: '', stderr: 'leaf race' } }, alive: [false], events: [{ type: 'timer', index: 0 }, { type: 'timer', index: 1 }] });
  assert.equal(nonzero.reports[0].killConfirmed, true);
  assert.match(nonzero.reports[0].stderr, /status=255/);
  const missing = runSupervisor({ taskkill: { exists: false }, events: [{ type: 'timer', index: 0 }, { type: 'timer', index: 1 }] });
  assert.equal(missing.reports[0].killConfirmed, false);
  assert.deepEqual(missing.kills.at(-1), [42, 'SIGKILL']);
  const taskkillError = runSupervisor({ taskkill: { exists: true, result: { status: null, error: { code: 'ENOENT' } } }, events: [{ type: 'timer', index: 0 }, { type: 'timer', index: 1 }] });
  assert.equal(taskkillError.reports[0].killConfirmed, false);
  assert.deepEqual(taskkillError.kills.at(-1), [42, 'SIGKILL']);
});

test('taskkill success cannot confirm a root that remains alive', () => {
  const result = runSupervisor({
    taskkill: { exists: true, result: { status: 0 } }, alive: Array(101).fill(true),
    events: [{ type: 'timer', index: 0 }, { type: 'timer', index: 1 }],
  });
  assert.equal(result.reports[0].killConfirmed, false);
  assert.match(result.reports[0].stderr, /UNCONFIRMED/);
  assert.deepEqual(result.kills.at(-1), [42, 'SIGKILL']);
});

test('supervisor preserves output, finishes once, and signals report publication failure', () => {
  const result = runSupervisor({ events: [
    { type: 'stdout', data: 'answer' }, { type: 'stderr', data: 'diagnostic' },
    { type: 'close', code: 0, signal: null }, { type: 'timer', index: 1 },
  ] });
  assert.equal(result.reports.length, 1);
  assert.equal(result.reports[0].stdout, 'answer');
  assert.equal(result.reports[0].stderr, 'diagnostic');
  assert.equal(result.exitCode, 0);
  const failed = runSupervisor({ writeError: true, events: [{ type: 'close', code: 0, signal: null }] });
  assert.equal(failed.exitCode, 4);
  assert.equal(failed.reports.length, 0);
});
