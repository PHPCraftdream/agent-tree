// Run process-tree kill (backends/shared/tree-kill.js). Real processes on this host: a detached root
// with a grandchild, killed by its own pids. The root is started by a short-lived helper, so the test
// process is not its parent (an unreaped zombie answers signal 0). Windows branches run through injected
// platform, spawn, file and clock seams, so the result does not depend on the host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { treeKillDeps, killProcessTree, descendantsOf } = await import('../../../../skills/agent-new/assets/backends/shared/tree-kill.js');

const REAL = { ...treeKillDeps };
test.afterEach(() => { Object.assign(treeKillDeps, REAL); });

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const esrch = () => Object.assign(new Error('no such process'), { code: 'ESRCH' });
const eperm = () => Object.assign(new Error('not permitted'), { code: 'EPERM' });
// A fake clock that advances only through the poll sleep.
function fakeClock() { let t = 0; treeKillDeps.now = () => t; treeKillDeps.sleep = (ms) => { t += ms; }; }

const ROOT_SRC = `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(process.env.TREE_TEST_FILE, String(g.pid));
setInterval(() => {}, 1000);`;
const HELPER_SRC = `const { spawn } = require('node:child_process');
const r = spawn(process.execPath, ['-e', ${JSON.stringify(ROOT_SRC)}], { detached: true, stdio: 'ignore', env: process.env });
r.unref();
process.stdout.write(String(r.pid)); // a plain string: console.log may colour a number
`;

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

test('kills a real detached root and its grandchild by their own pids; both confirmed gone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tree-kill-'));
  const file = join(dir, 'grandchild.pid');
  let root = null;
  let grand = null;
  try {
    const started = spawnSync(process.execPath, ['-e', HELPER_SRC], { encoding: 'utf8', env: { ...process.env, TREE_TEST_FILE: file }, windowsHide: true });
    root = Number(started.stdout.trim());
    assert.ok(Number.isInteger(root) && root > 0, `helper printed no root pid: ${started.stderr}`);
    for (let i = 0; i < 500 && !existsSync(file); i++) sleep(20);
    grand = Number(readFileSync(file, 'utf8'));
    assert.ok(Number.isInteger(grand) && grand > 0, 'the root wrote its grandchild pid');
    assert.ok(alive(root) && alive(grand), 'both are running before the kill');

    const killed = killProcessTree(root);
    assert.equal(killed.confirmed, true, killed.note);
    assert.equal(alive(root), false, 'the root is gone');
    assert.equal(alive(grand), false, 'the grandchild is gone');
  } finally {
    for (const pid of [root, grand]) { try { if (pid) process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a pid that is already gone is confirmed at once', () => {
  const r = killProcessTree(2147483646);
  assert.equal(r.confirmed, true, r.note);
});

test('the default seams read the real process table, loader record, clock and signal sender', () => {
  assert.equal(typeof REAL.psRows(), 'string');
  assert.ok(Array.isArray(REAL.sharedObjects()));
  assert.equal(typeof REAL.now(), 'number');
  REAL.sleep(1);
  assert.ok(REAL.kill(process.pid, 0));
  assert.equal(typeof REAL.fileExists, 'function');
});

test('descendantsOf walks the ps table breadth-first and skips malformed rows', () => {
  treeKillDeps.psRows = () => '10 1\n11 10\n12 10\n13 11\n\nnot numbers\n20 2\n';
  assert.deepEqual(descendantsOf(10), [11, 12, 13]);
  assert.deepEqual(descendantsOf(99), []);
});

test('POSIX: group kill and descendant kills; a missing group and an already-gone pid are tolerated', () => {
  const gone = new Set([99]); // listed as a descendant but already gone
  const signalled = [];
  treeKillDeps.platform = 'linux';
  treeKillDeps.psRows = () => '10 1\n11 10\n99 10\n';
  treeKillDeps.kill = (pid, signal) => {
    if (pid < 0) throw esrch(); // no group with that id
    if (gone.has(pid)) throw esrch();
    if (signal === 'SIGKILL') { signalled.push(pid); gone.add(pid); return true; }
    return true;
  };
  const r = killProcessTree(10);
  assert.equal(r.confirmed, true, r.note);
  assert.deepEqual(signalled, [10, 11], 'the root and the live descendant were signalled by pid');
  assert.match(r.note, /2 descendant\(s\)/);
});

test('POSIX: a pid that stays alive (EPERM counts as alive) is reported unconfirmed after the budget', () => {
  fakeClock();
  treeKillDeps.platform = 'linux';
  treeKillDeps.psRows = () => '';
  treeKillDeps.kill = () => { throw eperm(); };
  const r = killProcessTree(4242);
  assert.equal(r.confirmed, false);
  assert.match(r.note, /1 of 1 pid\(s\) still alive after 10 s/);
});

test('Windows: no taskkill at a system path, nothing is signalled', () => {
  treeKillDeps.platform = 'win32';
  treeKillDeps.sharedObjects = () => [];
  treeKillDeps.fileExists = () => false;
  let ran = false;
  treeKillDeps.spawnSync = () => { ran = true; return { status: 0 }; };
  const r = killProcessTree(4242);
  assert.equal(r.confirmed, false);
  assert.match(r.note, /not found at a system path/);
  assert.equal(ran, false);
});

test('Windows: taskkill by absolute path with /PID /T /F, confirmed by the root re-check', () => {
  treeKillDeps.platform = 'win32';
  treeKillDeps.sharedObjects = () => ['C:\\Windows\\System32\\kernel32.dll'];
  treeKillDeps.fileExists = (p) => p === 'C:/Windows/System32/taskkill.exe';
  let seen = null;
  treeKillDeps.spawnSync = (exe, args) => { seen = { exe, args }; return { status: 128 }; };
  treeKillDeps.kill = () => { throw esrch(); };
  const r = killProcessTree(4242);
  assert.equal(r.confirmed, true, r.note);
  assert.deepEqual(seen, { exe: 'C:/Windows/System32/taskkill.exe', args: ['/PID', '4242', '/T', '/F'] });
  assert.match(r.note, /taskkill \/T \/F/);
});

test('Windows: the literal taskkill is used when the loader record has no kernel32 directory', () => {
  treeKillDeps.platform = 'win32';
  treeKillDeps.sharedObjects = () => [42, 'C:/x/other.dll'];
  const literal = 'C:/Windows/System32/taskkill.exe';
  treeKillDeps.fileExists = (p) => p === literal;
  let exe = null;
  treeKillDeps.spawnSync = (e) => { exe = e; return { status: 0 }; };
  treeKillDeps.kill = () => { throw esrch(); };
  assert.equal(killProcessTree(4242).confirmed, true);
  assert.equal(exe, literal);
});

test('Windows: a kernel32 candidate that is not on disk falls back to the literal, then to none', () => {
  treeKillDeps.platform = 'win32';
  treeKillDeps.sharedObjects = () => ['D:/Win/kernel32.dll'];
  treeKillDeps.fileExists = () => false;
  assert.match(killProcessTree(4242).note, /not found/);
});

test('Windows: taskkill that cannot run is reported, with its error code or message', () => {
  treeKillDeps.platform = 'win32';
  treeKillDeps.sharedObjects = () => [];
  treeKillDeps.fileExists = () => true;
  treeKillDeps.spawnSync = () => ({ error: { code: 'ENOENT' } });
  assert.match(killProcessTree(4242).note, /could not be run \(ENOENT\)/);
  treeKillDeps.spawnSync = () => ({ error: { message: 'boom' } });
  assert.match(killProcessTree(4242).note, /could not be run \(boom\)/);
});

test('Windows: taskkill ran but the root pid is still alive after the budget: unconfirmed', () => {
  fakeClock();
  treeKillDeps.platform = 'win32';
  treeKillDeps.sharedObjects = () => [];
  treeKillDeps.fileExists = () => true;
  treeKillDeps.spawnSync = () => ({ status: 0 });
  treeKillDeps.kill = () => true;
  const r = killProcessTree(4242);
  assert.equal(r.confirmed, false);
  assert.match(r.note, /still alive after 10 s/);
});
