// Kills a run's process tree from another engine process (`runs cancel`). The verdict follows
// worker-src.js killTree: taskkill's exit status decides nothing; only the re-check of the pids decides.
// Windows: `taskkill /PID <pid> /T /F` by an absolute path (never PATH, cwd or an image name); root
// confirmed. POSIX: the root is a detached group leader, so kill(-pid) takes its group; the backend
// is a group leader of its own, so every descendant is listed (ps) before the first signal and
// killed by pid. Confirmed when the root and every listed descendant answer no longer.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const CONFIRM_MS = 10 * 1000;
const POLL_MS = 100;

// Test seams: the real defaults are the production values.
export const treeKillDeps = {
  platform: process.platform,
  spawnSync,
  kill: (pid, signal) => process.kill(pid, signal),
  psRows: () => { const r = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf8' }); return r.status === 0 ? r.stdout : ''; },
  sharedObjects: () => { const r = process.report.getReport(); return (r && r.sharedObjects) || []; },
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  now: () => Date.now(),
  fileExists: existsSync,
};

// EPERM: alive but not ours to signal.
function alive(pid) {
  try { treeKillDeps.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function confirmGone(pids) {
  const until = treeKillDeps.now() + CONFIRM_MS;
  for (;;) {
    if (!pids.some(alive)) return true;
    if (treeKillDeps.now() >= until) return false;
    treeKillDeps.sleep(POLL_MS);
  }
}

// Every descendant of `pid` in the process table, read before anything is signalled.
export function descendantsOf(pid) {
  const kids = new Map();
  for (const line of treeKillDeps.psRows().split('\n')) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (!Number.isInteger(child) || !Number.isInteger(parent)) continue;
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(child);
  }
  const out = [];
  const queue = [pid];
  while (queue.length) {
    for (const child of kids.get(queue.shift()) || []) { out.push(child); queue.push(child); }
  }
  return out;
}

// taskkill.exe: the directory kernel32.dll was loaded from, then the literal. Never PATH, cwd or env.
function taskkillPath() {
  for (const so of treeKillDeps.sharedObjects()) {
    if (typeof so !== 'string') continue;
    const norm = so.replace(/[\/]+/g, '/');
    if (!norm.toLowerCase().endsWith('/kernel32.dll')) continue;
    const cand = `${norm.slice(0, norm.lastIndexOf('/'))}/taskkill.exe`;
    if (treeKillDeps.fileExists(cand)) return cand;
    break;
  }
  const literal = 'C:/Windows/System32/taskkill.exe';
  return treeKillDeps.fileExists(literal) ? literal : null;
}

function killWindows(pid) {
  const exe = taskkillPath();
  if (!exe) return { confirmed: false, note: 'taskkill.exe was not found at a system path; nothing was signalled' };
  const tk = treeKillDeps.spawnSync(exe, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
  if (tk.error) return { confirmed: false, note: `taskkill could not be run (${tk.error.code || tk.error.message})` };
  return confirmGone([pid])
    ? { confirmed: true, note: 'taskkill /T /F; the root pid is gone' }
    : { confirmed: false, note: 'taskkill ran, but the root pid is still alive after 10 s' };
}

function killPosix(pid) {
  const tree = [pid, ...descendantsOf(pid)];
  try { treeKillDeps.kill(-pid, 'SIGKILL'); } catch { /* no such group: the listed pids below still apply */ }
  for (const p of tree) { try { treeKillDeps.kill(p, 'SIGKILL'); } catch { /* already gone */ } }
  return confirmGone(tree)
    ? { confirmed: true, note: `SIGKILL to the process group and ${tree.length - 1} descendant(s); all gone` }
    : { confirmed: false, note: `SIGKILL sent, but ${tree.filter(alive).length} of ${tree.length} pid(s) still alive after 10 s` };
}

// { confirmed, note }. Never throws: an unconfirmed kill is a verdict, not an error.
export function killProcessTree(pid) {
  return treeKillDeps.platform === 'win32' ? killWindows(pid) : killPosix(pid);
}
