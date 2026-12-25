// Local observations for recovery (§13): read-only Git and executor facts. Nothing is
// launched, retried, reclaimed or cleared, and no native session id is read out.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { RUNS_DIR, effectiveRunState, readRunDescriptor } from '../../../foundation/state/runs.js';
import { inSubtree } from '../../../foundation/state.js';
import { samePath } from '../../../foundation/git.js';
import { readMeta, walkMeta } from '../../../coordination/meta.js';
import { lockEntriesReadOnly } from '../../../views/locks-display/core.js';

export const observeDeps = {
  spawnSync, existsSync, readdirSync, realpath: realpathSync.native, readMeta, walkMeta, lockEntriesReadOnly,
  readRunDescriptor, effectiveRunState, runsDir: RUNS_DIR,
};
const FINISHED = new Set(['done', 'failed', 'refused']);

function gitEnv() {
  const inherited = Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name));
  return { ...Object.fromEntries(inherited), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}
function runGit(directory, args) {
  return observeDeps.spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', directory, ...args], {
    encoding: 'utf8', env: gitEnv(), timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
}
const failed = (result) => Boolean(result.error) || result.status !== 0;
// No pid: the process never existed (a sandbox that forbids child processes, or no git).
const notStarted = (result) => Boolean(result.error) && !result.pid;
function git(directory, args) {
  const result = runGit(directory, args);
  return failed(result) ? null : result.stdout;
}
function trimmed(directory, args) {
  const out = git(directory, args);
  return out === null || out.trim() === '' ? null : out.trim();
}
// Entries of `status --porcelain -z`; a rename or copy carries a second path.
const STATUS = ['status', '--porcelain', '-z'];
function countEntries(out) {
  const tokens = out.split('\0').filter(Boolean);
  let count = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    count += 1;
    if (/^[RC]/.test(tokens[i])) i += 1;
  }
  return count;
}
function dirtyCount(directory, extra = []) {
  const out = git(directory, [...STATUS, ...extra]);
  return out === null ? null : countEntries(out);
}
const numberOf = (text) => (text === null ? null : Number(text));
// `outsideSince` (the checkpoint only): later commits that changed files outside the agents root.
function documentFacts(root, path) {
  const last = trimmed(root, ['log', '-1', '--format=%H %h %cI', '--', path]);
  const [full, short, at] = last === null ? [] : last.split(' ');
  const since = (...scope) => (last === null ? null : numberOf(trimmed(root, ['rev-list', '--count', `${full}..HEAD`, ...scope])));
  return {
    path,
    committed: last === null ? null : { commit: short, at },
    modified: (dirtyCount(root, ['--', path]) ?? 0) > 0,
    commitsSince: since(),
    ...(path.endsWith('/checkpoint.md') ? { outsideSince: since('--', ':(top)', ':(exclude).') } : {}),
  };
}

export function observeGit(projectDir, root, paths) {
  if (!observeDeps.existsSync(join(projectDir, '.git'))) return { available: false, reason: 'not_a_git_repository' };
  const status = runGit(projectDir, STATUS);
  if (failed(status)) {
    return {
      available: false,
      reason: notStarted(status) ? 'git_not_started' : 'git_failed',
      cause: status.error ? status.error.code ?? 'no error code' : `exit ${status.status}`,
    };
  }
  return {
    available: true,
    branch: trimmed(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD']),
    head: trimmed(projectDir, ['rev-parse', '--short', 'HEAD']),
    dirty: countEntries(status.stdout),
    documents: paths.map((path) => documentFacts(root, path)),
  };
}

function worktrees(projectDir) {
  const result = runGit(projectDir, ['worktree', 'list', '--porcelain']);
  if (notStarted(result)) return null;
  if (failed(result)) return [];
  return result.stdout.split(/\r?\n\r?\n/).filter((block) => block.startsWith('worktree ')).map((block) => {
    const lines = block.split(/\r?\n/);
    const branch = lines.find((line) => line.startsWith('branch '));
    return { path: lines[0].slice('worktree '.length), branch: branch ? branch.slice('branch refs/heads/'.length) : null };
  });
}

// Where a recorded attempt ran, without exposing its path. Git runs only inside a
// worktree this repository itself lists.
export function relateWorktree(projectDir, recorded) {
  if (typeof recorded !== 'string' || recorded === '') return { relation: 'unknown' };
  const canonical = (path) => { // short and linked spellings of one directory
    try { return observeDeps.realpath(path); } catch { return path; }
  };
  const wanted = canonical(recorded);
  if (samePath(wanted, canonical(projectDir))) return { relation: 'current' };
  const listed = worktrees(projectDir);
  if (listed === null) return { relation: 'unknown' };
  const known = listed.find((entry) => samePath(canonical(entry.path), wanted));
  if (known) return { relation: 'other', branch: known.branch, dirty: dirtyCount(known.path) };
  return { relation: observeDeps.existsSync(recorded) ? 'foreign' : 'missing' };
}

function sessionRows(address) {
  const meta = observeDeps.readMeta(address);
  const locks = observeDeps.lockEntriesReadOnly(address);
  const calls = new Map(locks.filter((lock) => !lock.guard && !lock.gitOrphanSuspected)
    .map((lock) => [lock.session, lock.status]));
  const sessions = meta?.sessions ?? {};
  const names = [...new Set([...Object.keys(sessions), ...calls.keys()])];
  return {
    gitOrphan: locks.some((lock) => lock.gitOrphanSuspected),
    rows: names.map((name) => ({
      address,
      name,
      backend: sessions[name]?.backend ?? null,
      state: sessions[name]?.state === 'closed' ? 'closed' : 'open',
      call: calls.get(name) ?? 'none',
    })),
  };
}

function runRows(address) {
  let names = [];
  try { names = observeDeps.readdirSync(observeDeps.runsDir); }
  catch (error) { if (error.code !== 'ENOENT') return { rows: [], unreadable: 1 }; }
  const rows = [];
  let unreadable = 0;
  for (const file of names.filter((name) => /^\d+-\d+\.json$/.test(name))) {
    const descriptor = observeDeps.readRunDescriptor(file.slice(0, -'.json'.length));
    if (descriptor === null) { unreadable += 1; continue; }
    if (typeof descriptor.address !== 'string' || !inSubtree(address, descriptor.address)) continue;
    const state = observeDeps.effectiveRunState(descriptor);
    if (FINISHED.has(state)) continue;
    rows.push({ run_id: descriptor.run_id, address: descriptor.address, session: descriptor.session ?? null, state });
  }
  return { rows, unreadable };
}

// Executors of the node and its subtree. A leftover lock is `unknown`, never idle: a
// dead wrapper does not prove that the whole executor group ended (#43).
export function observeExecutors(address) {
  const meta = observeDeps.readMeta(address);
  if (!meta) return { status: 'unavailable', sessions: [], runs: [] };
  const nodes = [...new Set([address, ...observeDeps.walkMeta(address)])];
  const scanned = nodes.map(sessionRows);
  const sessions = scanned.flatMap((node) => node.rows).filter((row) => row.address === address || row.call !== 'none');
  const { rows: runs, unreadable } = runRows(address);
  let status = 'idle';
  if (sessions.some((row) => row.call === 'live') || runs.some((row) => row.state === 'running')) status = 'active';
  else if (sessions.some((row) => row.call !== 'none') || runs.length > 0 || unreadable > 0
    || scanned.some((node) => node.gitOrphan)) status = 'unknown';
  else if (meta.restored_from_profile === true && sessions.length === 0) status = 'unavailable';
  return { status, sessions, runs };
}
