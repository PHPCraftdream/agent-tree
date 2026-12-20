// Pending-commit store and retry verification for cell_commits=task
// (task-commit.js holds the screening/core; this file the pending intent
// bookkeeping and the shared low-level store/fs helpers). Import direction:
// task-commit.js imports this file; never the reverse — no cycle.
//
// H1 boundary: a retry commits ONLY the byte-identical versions the intent
// recorded ({path: sha256|null} at intent-write time) with an unchanged index
// per path. Any drift, vanished/morphed path, or staged change drops the
// WHOLE entry as expired — a retry never publishes new bytes under an old
// message.
import { lstatSync, readFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { cellDir, metaDir, writeJsonAtomic, isSafeShortName } from '../state.js';
import { repositoryDeps, taskCommitGuards, taskCommitGate, childCellNames } from './repository.js';
import { haltIfKillUnconfirmed, GitTreeKillUnconfirmedError } from './orphan.js';
import { buildTaskSnapshot } from './task-tree.js';

// --- shared low-level helpers (the task path never writes the user's index before publication).

// Binding budget: one task may pin at most this many files, with a per-path
// character cap (the pending validator needs pathMax); re-exported.
export const TASK_TRACK_LIMITS = Object.freeze({ files: 8, pathMax: 200 });

// All git goes through repositoryDeps.gitCell; all fs access goes through
// this seam (mirrors memoryDeps/repositoryDeps) so tests can inject fakes.
export const taskCommitDeps = { lstatSync, readFileSync, mkdirSync, createHash };
export function setTaskCommitDeps(overrides = {}) {
  Object.assign(taskCommitDeps, { lstatSync, readFileSync, mkdirSync, createHash, ...overrides });
}

// Service stores live under _meta/<address>/ — already gitignored project-wide,
// so the tracking data itself never enters history.
export const pendingPath = (address) => join(metaDir(address), 'pending-task-commits.json');

// git pathspec magic: the literal form of a cell-relative path (stores keep the raw path).
export const lit = (p) => `:(literal)${p}`;
export function readJsonStore(path, fallback) {
  let raw;
  try { raw = taskCommitDeps.readFileSync(path, 'utf8'); } catch { return fallback; }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback; // null/primitive reads as absent
  } catch { return fallback; }
}

export function writeJsonStore(path, value) {
  taskCommitDeps.mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomic(path, JSON.stringify(value, null, 2) + '\n');
}

export function sha256Of(full) {
  return taskCommitDeps.createHash('sha256').update(taskCommitDeps.readFileSync(full)).digest('hex');
}

// Только ENOENT для перенесённого задания разрешает удалить старый путь.
export function buildTaskEntries(address, spec, confirms = {}, brief = null) {
  const entries = [];
  const unreadable = (p, why) => ({ entries, refusal: { result: 'failed', refused: true,
    reason: `could not read the confirmed bytes for ${p} (${why})` } });
  for (const p of spec) {
    const full = join(cellDir(address), ...p.split('/'));
    let st = null;
    try { st = repositoryDeps.lstat(full); }
    catch (err) {
      if (err && err.code === 'ENOENT') st = null; // the ONLY absence proof
      else return unreadable(p, `lstat failed: ${err && err.code ? err.code : err.message}`);
    }
    if (st && !st.isFile()) return unreadable(p, 'not a regular file');
    if (!st) {
      if (confirms[p] !== undefined) return unreadable(p, 'missing from the worktree');
      const tracked = repositoryDeps.gitCell(address, ['ls-files', '--', lit(p)]);
      haltIfKillUnconfirmed(address, tracked, `ls-files (${p})`);
      const proven = p === `tasks/${brief}` && spec.includes(`tasks/done/${brief}`)
        && tracked.status === 0 && (tracked.stdout || '').trim() !== '';
      if (!proven) return unreadable(p, 'missing from the worktree');
      entries.push({ path: p, remove: true });
      continue;
    }
    let blob;
    try { blob = repositoryDeps.readFile(full); }
    catch (err) {
      if (confirms[p] !== undefined) return unreadable(p, err.message);
      throw err; // unconfirmed spec path: infrastructure, retryable
    }
    entries.push({ path: p, blob, mode: null, sha256: taskCommitDeps.createHash('sha256').update(blob).digest('hex') });
  }
  return { entries, refusal: null };
}

// True when `rel` (cell-relative) exists in the worktree OR the index — the
// only paths the task close's real `add -A` may name (a pathspec matching
// nothing fails the add outright).
export function presentInWorktreeOrIndex(address, rel) {
  const ls = repositoryDeps.gitCell(address, ['ls-files', '--', lit(rel)]);
  haltIfKillUnconfirmed(address, ls, `ls-files (${rel})`);
  if (ls.status === 0 && (ls.stdout || '').trim()) return true;
  try { return taskCommitDeps.lstatSync(join(cellDir(address), ...rel.split('/'))).isFile(); } catch { return false; }
}

// .gitignore-hidden paths of the spec: dropped, reported, never pending.
// `check-ignore -z` is REQUIRED: plain output C-quotes non-ASCII names, which
// would never equal the raw spec path — the ignored file would be silently
// PUBLISHED. -z answers raw NUL-separated paths, so membership is exact.
export function ignoredSpecPaths(address, spec) {
  if (!spec.length) return [];
  const res = repositoryDeps.gitCell(address, ['check-ignore', '-z', '--', ...spec]);
  haltIfKillUnconfirmed(address, res, 'check-ignore');
  if (res.status !== 0) return []; // 1: nothing ignored
  return (res.stdout || '').split('\0').map((s) => s.trim()).filter(Boolean);
}

// A pending entry is valid only if its shape is exactly what core() wrote:
// a string message, a non-empty array of path-safe strings, and a versions
// map of intent-time content hashes (or null for an expected-absent path).
// A legacy/hand-edited entry without versions is dropped as expired.
export function pendingEntryProblem(address, entry) {
  if (!entry || typeof entry !== 'object') return 'not an object';
  if (typeof entry.message !== 'string' || !entry.message) return 'message must be a non-empty string';
  if (!Array.isArray(entry.spec) || entry.spec.length === 0) return 'spec must be a non-empty array of paths';
  if (!entry.versions || typeof entry.versions !== 'object' || Array.isArray(entry.versions)) {
    return 'versions must record each spec path\'s content hash at intent time (or null for absent)';
  }
  for (const [p, sha] of Object.entries(entry.versions)) {
    if (sha !== null && typeof sha !== 'string') return `versions["${p}"] must be a sha256 string or null`;
  }
  for (const p of entry.spec) {
    const problem = pathShapeProblemShared(address, p);
    if (problem) return `spec path refused: ${problem}`;
  }
  return null;
}

// The path-SHAPE rules a pending spec path must satisfy, without the
// file-existence rules (a pending entry may name an absent path). Mirrors
// task-commit.js's pathShapeProblem with allowManaged=true; duplicated here
// (not imported) to keep the import direction one-way.
function pathShapeProblemShared(address, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return 'the path must be a non-empty string';
  if (rawPath.length > TASK_TRACK_LIMITS.pathMax) return `the path is longer than ${TASK_TRACK_LIMITS.pathMax} characters`;
  if (rawPath.includes('\\')) return 'backslashes are not allowed — use forward slashes';
  if (rawPath.startsWith('/')) return 'the path is cell-relative and must not start with "/"';
  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (!isSafeShortName(seg)) return `the segment "${seg}" is not a safe name (no ".", "..", empty, or Windows-invalid names)`;
  }
  if (childCellNames(address).includes(segments[0])) return `"${segments[0]}/" is a child cell — a parent task cannot track inside it`;
  return null;
}

// H1 helper: the {path: sha256|null} map of a spec's CURRENT worktree content
// (null = expected absent); the retry verifies byte identity against it.
export function specVersions(address, spec) {
  const versions = {};
  for (const p of spec) {
    try { versions[p] = sha256Of(join(cellDir(address), ...p.split('/'))); }
    catch { versions[p] = null; }
  }
  return versions;
}

// H1 verification for one pending entry: a violation reason, or null when
// every path is byte-identical to the recorded version with an unchanged index.
function pendingVersionsProblem(address, entry, paths) {
  for (const p of paths) {
    const expected = entry.versions[p];
    const full = join(cellDir(address), ...p.split('/'));
    let st = null;
    try { st = taskCommitDeps.lstatSync(full); } catch { st = null; }
    if (!st) {
      if (expected !== null) return `${p} disappeared since the failed attempt, but the intent recorded content for it`;
      continue;
    }
    if (!st.isFile()) return `the path is now a directory: ${p}`;
    if (expected === null) return `the intent recorded ${p} as absent, but it exists now — a retry commits only the version the intent recorded`;
    let current = null;
    try { current = sha256Of(full); } catch { current = null; }
    if (current === null || current !== expected) {
      return `the content of ${p} changed since the failed attempt — a retry commits only the byte-identical version the intent recorded`;
    }
    const ix = repositoryDeps.gitCell(address, ['diff', '--cached', '--quiet', '--', lit(p)]);
    haltIfKillUnconfirmed(address, ix, `diff --cached --quiet (${p})`);
    if (ix.status === 1) return `the index changed since the failed attempt (${p} is staged)`;
    if (ix.status !== 0) return `git could not compare the index for ${p} (diff exited ${ix.status})`;
  }
  return null;
}

// A pending entry is dropped as expired after this many failed attempts.
const PENDING_MAX_ATTEMPTS = 3;
// Retried pendings: validate, re-filter each spec against the CURRENT
// worktree/index and .gitignore, verify byte identity + unchanged index (H1),
// cap attempts. Returns { remaining, retried, expired }.
export function retryPendings(address) {
  const pending = readJsonStore(pendingPath(address), { version: 1, commits: [] });
  const queue = Array.isArray(pending.commits) ? pending.commits : [];
  const remaining = [];
  let retried = 0;
  let expired = 0;
  const drop = (entry, why) => {
    expired++;
    console.error(`[agent-tree] pending task commit dropped for "${address}" (${why}): ${(entry && entry.message) ?? String(entry)}`);
  };
  for (const entry of queue) {
    const problem = pendingEntryProblem(address, entry);
    if (problem) { drop(entry, problem); continue; }
    const attempts = (Number.isInteger(entry.attempts) && entry.attempts > 0 ? entry.attempts : 0) + 1;
    if (attempts > PENDING_MAX_ATTEMPTS) { drop(entry, `exceeded ${PENDING_MAX_ATTEMPTS} attempts`); continue; }
    const ignored = new Set(ignoredSpecPaths(address, entry.spec));
    const alive = entry.spec.filter((p) => !ignored.has(p) && presentInWorktreeOrIndex(address, p));
    if (!alive.length) { drop(entry, 'none of its paths exist in the worktree or index anymore'); continue; }
    // H1, all-or-nothing BEFORE any add/commit: byte-identical AND
    // index-unchanged, or the WHOLE entry drops — a retry commits only what
    // it vouched.
    const violation = pendingVersionsProblem(address, entry, alive);
    if (violation) { drop(entry, violation); continue; } // versions-drift refusal: dropped, NEVER retried into new bytes
    // Same guards/gate/publisher pipeline as a fresh close (read-only gate).
    const guard = taskCommitGuards(address);
    if (guard) { remaining.push({ ...entry, spec: alive, attempts }); continue; }
    const gate = taskCommitGate(address, ['--', ...alive.map(lit)], 'commitTaskCell');
    if (gate && gate.result === 'failed') {
      console.error(`[agent-tree] commitTaskCell("${address}"): pending retry failed: ${gate.reason}`);
      remaining.push({ ...entry, spec: alive, attempts });
      continue;
    }
    if (gate) { retried++; continue; } // empty: nothing of this spec is dirty anymore
    // Reading the publication bytes can fail (fs error → stays pending) or
    // REFUSE (owner state — dropped, mirroring core()'s refusal semantics).
    let built;
    try {
      // Paths the intent VOUCHED content for are passed as "confirms": a
      // read problem on one of them is a REFUSAL, never a silent removal.
      const vouched = Object.fromEntries(alive.filter((p) => entry.versions[p]).map((p) => [p, entry.versions[p]]));
      built = buildTaskEntries(address, alive, vouched, entry.message.match(/^task done: (.+)$/)?.[1] ?? null);
    } catch (e) { /* node:coverage ignore next 4 */ // spec bytes unreadable: an OS read failure
      console.error(`[agent-tree] commitTaskCell("${address}"): pending retry failed: could not read the spec bytes (${e.message})`);
      remaining.push({ ...entry, spec: alive, attempts });
      continue;
    }
    if (built.refusal) { drop(entry, built.refusal.reason); continue; }
    const { entries } = built;
    // Publication-time drift check (mirror of core()'s confirm check): the
    // publication bytes must match the intent's versions — else expired.
    const drift = entries.find((e) => {
      const expected = entry.versions[e.path];
      // A removal is only honest when the intent recorded the path ABSENT
      // (null); everything else must hash byte-identically to the version.
      if (e.remove) return expected !== null;
      return expected !== e.sha256;
    });
    if (drift) { drop(entry, `the content of ${drift.path} changed between verification and publication — a retry commits only the byte-identical version the intent recorded`); continue; }
    let outcome;
    try {
      outcome = commitTaskSnapshot(address, entry.message, entries, { fnName: 'commitTaskCell' });
    } catch (error) {
      if (!(error instanceof GitTreeKillUnconfirmedError)) throw error;
      remaining.push({ ...entry, attempts }, ...queue.slice(queue.indexOf(entry) + 1));
      return { remaining, retried, expired, stopped: error.message };
    }
    if (outcome.result === 'committed') {
      // The publisher installed the index itself; a rename failure arrives
      // as `committed` with `unaligned` set (diagnostic printed) — never retried.
      if (outcome.unaligned && outcome.unaligned.length) {
        console.error(`[agent-tree] commitTaskCell("${address}"): pending retry committed, but the index is not aligned for: ${outcome.unaligned.join(', ')} — see the diagnostics above`);
      }
      retried++;
    }
    else {
      // Surface the UNDERLYING reason: a pending that stays must say why.
      console.error(`[agent-tree] commitTaskCell("${address}"): pending retry failed: ${outcome.reason}`);
      if (outcome.undetermined) { drop(entry, outcome.reason); continue; } // unknown publication outcome: never kept for another retry
      remaining.push({ ...entry, spec: alive, attempts });
    }
  }
  return { remaining, retried, expired };
}

// --- Publication PHASE 1-2 (moved from task-tree.js: the git/ dir is capped at seven
// files; re-exported via task-commit.js/git.js — both the close and the retry call it).
// PHASE 1 prepares the full new index OUTSIDE the real index as ONE consistent
// snapshot: the CURRENT index BYTES are copied first, then `ls-files -s
// --full-name -z -- ':/'` (whole index, raw names) is derived FROM THAT COPY
// under GIT_INDEX_FILE (a foreign `git add` mid-prepare can never make the
// capture clean while the bytes are stale); `update-index` mutates the COPY
// ONLY; the copy is verified against its own capture except our paths; a
// staged conflict refuses BEFORE publication; a STALE base (≤2 attempts)
// refuses. PHASE 2 takes EXCLUSIVE ownership via `<gitDir>/index.lock` ('wx'
// write of the PREPARED bytes — no existsSync pre-check: EEXIST is
// TEMPORARILY busy → PENDING), re-checks the real index bytes UNDER that
// lock, publishes with one CAS `update-ref HEAD <commit> <bornSha>`, and
// INSTALLS with the atomic rename(index.lock, index). update-ref failure =
// NON-publication (pending with reason); an UNCONFIRMED kill at update-ref =
// UNDETERMINED — NO pending retry; rename failure = PUBLISHED-BUT-UNALIGNED
// ('committed' + `unaligned` + quoted manual commands — NEVER retried); a
// crash between our lock write and the rename leaves OUR index.lock.

const errTextOf = (res) => (res.stderr || '').trim();
const failedOutcome = (reason) => ({ result: 'failed', reason });
function gitRun(address, args, label, opts) {
  const res = repositoryDeps.gitCell(address, args, opts);
  haltIfKillUnconfirmed(address, res, `${args[0]} (${label})`);
  return res;
}
let preparedCounter = 0;
// Best-effort cleanup of OUR OWN prepared copy (unique pid+counter name — we
// never unlink a file we did not create; an unlink failure is diagnostic-only).
const discardPrepared = (p) => { if (!p) return; try { repositoryDeps.unlink(p); }
  catch (err) { console.error(`[agent-tree] could not remove the prepared index copy (${err.code || err.message})`); } };
// POSIX single-quote shell quoting for the manual recovery commands.
const quoteForShell = (p) => `'${String(p).replace(/'/g, `'\\''`)}'`;

export function commitTaskSnapshot(address, message, entries, { fnName = 'commitTaskCell' } = {}) {
  // PHASE 0 (task-tree.js buildTaskSnapshot): odb-only object writes.
  const built = buildTaskSnapshot(address, message, entries, { fnName });
  if (built.result === 'failed') return built; // refusal or infrastructure, classified by PHASE 0
  const { commit, bornSha, tree, aligned } = built;
  // a. gitDir (busy is detected only by the exclusive 'wx' create below —
  // no existsSync pre-checks anywhere; a foreign lock is NEVER deleted).
  const gitDirRes = gitRun(address, ['rev-parse', '--absolute-git-dir'], 'rev-parse --absolute-git-dir');
  if (gitDirRes.status !== 0) return failedOutcome(`git could not report the git directory (rev-parse exited ${gitDirRes.status}): ${errTextOf(gitDirRes)}`);
  const gitDir = (gitDirRes.stdout || '').trim();
  const lockPath = join(gitDir, 'index.lock');
  const indexPath = join(gitDir, 'index');
  const busyPending = () => ({ result: 'failed', reason: 'the index is locked by another git process — the publication was not attempted and the intent stays recorded; the next close retries it' });
  const staleRefusal = () => ({ result: 'failed', refused: true, reason: 'the index changed while the update was being prepared — refusing to publish an update based on a stale index' });
  const stagedRefusal = (p) => ({ result: 'failed', refused: true, reason: `the index holds a staged change for ${p} that is not part of this commit — resolve or commit it first` });
  // `-z` (raw NUL-separated names — plain output C-quotes non-ASCII names,
  // so Cyrillic paths would mis-parse) + `--full-name` + pathspec ':/' list
  // the WHOLE index regardless of the cell cwd. Lines: `<mode> <sha> <stage>\t<path>`.
  const LS = ['ls-files', '-s', '--full-name', '-z', '--', ':/'];
  const parseIndexList = (stdout) => {
    const map = new Map();
    for (const line of (stdout || '').split('\0')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      if (tab === -1) return null;
      const head = line.slice(0, tab).trim().split(/\s+/);
      if (head.length !== 3) return null;
      map.set(line.slice(tab + 1), `${head[0]} ${head[1]}`);
    }
    return map;
  };
  const bytesEqual = (a, b) => Buffer.from(a).equals(Buffer.from(b));
  // One prepare attempt (steps c-e): 'ok' | 'stale' | 'failed' (infra → pending).
  const prepareAttempt = () => {
    // c. ONE consistent snapshot: copy the index BYTES first, then derive the
    // capture FROM THOSE EXACT BYTES (git reads the copy under GIT_INDEX_FILE)
    // — the capture and the base are the same bytes by construction.
    let base;
    try { base = repositoryDeps.readFile(indexPath); }
    catch { return { state: 'failed', temp: null, outcome: { result: 'failed', refused: true, reason: 'the repository has no index to prepare — the first commit belongs to the owner' } }; }
    const preparedPath = join(gitDir, `agent-tree-prepared-index-${process.pid}-${preparedCounter++}`);
    try { repositoryDeps.writeFile(preparedPath, base, { flag: 'wx' }); }
    catch (err) { return { state: 'failed', temp: null, outcome: failedOutcome(`could not write the prepared index copy (${err.code || err.message})`) }; }
    try {
      const cap = gitRun(address, LS, 'ls-files -s (index capture)', { env: { GIT_INDEX_FILE: preparedPath } });
      if (cap.status !== 0) return { state: 'failed', temp: preparedPath, outcome: failedOutcome(`git could not read the index for publication (ls-files exited ${cap.status}): ${errTextOf(cap)}`) };
      const capture = parseIndexList(cap.stdout);
      if (capture === null) return { state: 'failed', temp: preparedPath, outcome: failedOutcome('git ls-files -s answered an entry without the mode/sha/stage<TAB>path shape — refusing to prepare from a misread index') };
      // d. mutate ONLY the temp copy (GIT_INDEX_FILE locks the TEMP index; NO
      // runIndexed retry — a failure is a preparation failure, not busy).
      for (const a of aligned) {
        const args = a.remove
          // update-index takes LITERAL file operands (no pathspec magic) and
          // cacheinfo's path is an INDEX path — git's cwd IS the cell.
          ? ['update-index', '--force-remove', a.cellRel]
          : ['update-index', '--add', '--cacheinfo', `${a.mode},${a.blob},${a.rootRel}`];
        const res = gitRun(address, args, 'update-index (prepared index)', { env: { GIT_INDEX_FILE: preparedPath } });
        if (res.status !== 0) return { state: 'failed', temp: preparedPath, outcome: failedOutcome(`git update-index failed for ${a.rootRel} under the prepared index (status=${res.status}): ${errTextOf(res)}`) };
      }
      // e. verify: the prepared listing must equal the capture EXACTLY except
      // our paths; a differing foreign entry proves the index moved → stale.
      const ver = gitRun(address, LS, 'ls-files -s (prepared index)', { env: { GIT_INDEX_FILE: preparedPath } });
      if (ver.status !== 0) return { state: 'failed', temp: preparedPath, outcome: failedOutcome(`git could not verify the prepared index (ls-files exited ${ver.status}): ${errTextOf(ver)}`) };
      const preparedMap = parseIndexList(ver.stdout);
      if (preparedMap === null) return { state: 'failed', temp: preparedPath, outcome: failedOutcome('git ls-files -s answered an entry without the mode/sha/stage<TAB>path shape — refusing to publish an unverified index') };
      const ours = new Map(aligned.filter((a) => !a.remove).map((a) => [a.rootRel, `${a.mode} ${a.blob}`]));
      const removed = new Set(aligned.filter((a) => a.remove).map((a) => a.rootRel));
      // our paths MUST be present (adds) / absent (removals) in the copy.
      for (const a of aligned) {
        if (a.remove ? preparedMap.has(a.rootRel) : !preparedMap.has(a.rootRel)) return { state: 'failed', temp: preparedPath, outcome: failedOutcome(a.remove ? `the prepared index still holds ${a.rootRel}, which this commit removes` : `the prepared index does not hold the published entry for ${a.rootRel}`) };
      }
      for (const p of new Set([...preparedMap.keys(), ...capture.keys()])) {
        if (ours.has(p)) {
          if (preparedMap.get(p) !== ours.get(p)) return { state: 'failed', temp: preparedPath, outcome: failedOutcome(`the prepared index entry for ${p} does not match the published blob`) };
          continue;
        }
        if (removed.has(p)) continue;
        if (preparedMap.get(p) !== capture.get(p)) return { state: 'stale', temp: preparedPath };
      }
      // e (continued): staleness = the real index file's bytes differ from base.
      let now;
      try { now = repositoryDeps.readFile(indexPath); } catch { return { state: 'stale', temp: preparedPath }; }
      if (!bytesEqual(now, base)) return { state: 'stale', temp: preparedPath };
      return { state: 'ok', capture, bytes: base, temp: preparedPath };
    } catch (e) {
      discardPrepared(preparedPath); // a kill-unconfirmed throw must not leak the copy
      throw e;
    }
  };
  let prepared = null; // attempt loop: at most 2 prepare attempts, then the stale refusal.
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = prepareAttempt();
    if (res.state === 'stale') {
      discardPrepared(res.temp);
      if (attempt === 1) return staleRefusal();
      continue;
    }
    if (res.state === 'failed') { discardPrepared(res.temp); return res.outcome; }
    // f. staged-conflict refusal BEFORE ANY publication, against the captured
    // index: captured (mode, blob) must equal the HEAD entry this snapshot
    // replaces — a differing blob/MODE (chmod) or staged deletion refuses.
    let conflict = null;
    for (const a of aligned) {
      const staged = res.capture.get(a.rootRel);
      if (staged === undefined) {
        if (a.headBlob !== null) { conflict = stagedRefusal(a.rootRel); break; }
        continue; // new to HEAD, nothing staged: nothing to clobber
      }
      const [m, id] = staged.split(' ');
      if (m !== a.headMode || id !== a.headBlob) { conflict = stagedRefusal(a.rootRel); break; }
    }
    if (conflict) { discardPrepared(res.temp); return conflict; }
    // ===== PHASE 2: EXCLUSIVE OWNERSHIP — publish, then install =====
    // g. write the PREPARED bytes (read back from OUR copy — never the
    // original base) to index.lock; the 'wx' create IS the ownership.
    let lockBytes;
    try { lockBytes = repositoryDeps.readFile(res.temp); }
    catch (err) { discardPrepared(res.temp); return failedOutcome(`could not read back the prepared index bytes (${err.code || err.message})`); }
    try {
      repositoryDeps.writeFile(lockPath, lockBytes, { flag: 'wx' });
    } catch (err) {
      discardPrepared(res.temp);
      if (err && err.code === 'EEXIST') return busyPending();
      return failedOutcome(`could not create the index lock for publication (${err.code || err.message})`);
    }
    // h. UNDER THE LOCK: the real index bytes must still equal base (nothing
    // can change under our lock, so the conflict conclusions stay valid).
    let now = null;
    try { now = repositoryDeps.readFile(indexPath); } catch { now = null; }
    if (!now || !bytesEqual(now, res.bytes)) { /* node:coverage ignore next 5 */ // index changed under the held lock: a race
      discardPrepared(res.temp);
      try { repositoryDeps.unlink(lockPath); } catch { /* best effort */ }
      if (attempt === 1) return staleRefusal();
      continue;
    }
    prepared = res;
    break;
  }
  const publishedEntries = () => aligned.map((a) => a.remove
    ? { rootRel: a.rootRel, path: a.cellRel, remove: true }
    : { rootRel: a.rootRel, path: a.cellRel, mode: a.mode, blob: a.blob });
  const releaseLock = () => { try { repositoryDeps.unlink(lockPath); } catch { /* best effort */ } };
  try {
    // i. PUBLISH: one atomic CAS ref update; a DETERMINED failure is
    // NON-publication (lock + temp removed, pending with reason).
    let ref;
    try {
      ref = gitRun(address, ['update-ref', 'HEAD', commit, bornSha], 'update-ref HEAD');
    } catch (e) {
      if (!(e instanceof GitTreeKillUnconfirmedError)) throw e;
      // Kill UNCONFIRMED at publication: UNDETERMINED — never a pending retry
      // (core() records none for `undetermined`).
      discardPrepared(prepared.temp);
      releaseLock();
      console.error(`[agent-tree] ${fnName}("${address}"): the update-ref kill was UNCONFIRMED — the publication outcome is unknown: ${e.message}`);
      return { result: 'failed', undetermined: true, reason: `the update-ref outcome is unknown (${e.message})` };
    }
    if (ref.status !== 0) {
      discardPrepared(prepared.temp);
      releaseLock();
      return failedOutcome(`git update-ref failed: ${errTextOf(ref)}`);
    }
    // install: the standard atomic rename of our lock onto the real index.
    try {
      repositoryDeps.rename(lockPath, indexPath);
    } catch (err) {
      // PUBLISHED-BUT-UNALIGNED: the commit IS in; the prepared index is not
      // installed — distinguishable, never retried; OUR index.lock remains.
      discardPrepared(prepared.temp);
      const manual = aligned.map((a) => a.remove
        ? `git update-index --force-remove ${quoteForShell(a.cellRel)}`
        : `git update-index --add --cacheinfo ${a.mode},${a.blob},${quoteForShell(a.rootRel)}`).join('; ');
      console.error(`[agent-tree] ${fnName}("${address}"): the commit is published; the prepared index could not be installed (${err.code || err.message}) — the stale index.lock remains; clear it and run: ${manual}`);
      return { result: 'committed', commit, tree, published: publishedEntries(), unaligned: aligned.map((a) => a.rootRel) };
    }
    // j. success cleanup (the prepared copy is gone; NO `unaligned` here).
    discardPrepared(prepared.temp);
    return { result: 'committed', commit, tree, published: publishedEntries() };
  } catch (e) { /* node:coverage ignore next 8 */ // kill unconfirmed: needs a hung git process
    if (e instanceof GitTreeKillUnconfirmedError) {
      // Kill UNCONFIRMED BEFORE publication — nothing published; release our
      // lock and copy, then rethrow (the caller's kept intent stays honest).
      discardPrepared(prepared.temp);
      releaseLock();
    }
    throw e;
  }
}
