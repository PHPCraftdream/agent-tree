// Task-scoped commit layer for cell_commits=task.
//
// Why this exists: a path alone proves nothing about WHO changed a file. Provenance is
// built from an EXPLICIT act: `task open --track <path>` records the file's content hash at
// open, and the close commit takes a tracked file only when its content actually changed
// since then, attribution is unambiguous (no other open task tracks it; the owner has not
// staged different content) AND the owner CONFIRMED the exact final bytes at close
// (`task done --confirm <path>@<sha256>`, H7 — the open-time hash proves only the baseline).
// Anything unbound, ambiguous, unconfirmed or unpublishable is reported, never committed,
// never lost. The pathspec is built dynamically so a path existing nowhere (worktree or
// index) is left out (the `send --task` close). Publication is PLUMBING (task-tree.js):
// `hash-object --stdin --path` (attributes honored — bytes as git would store them), a
// level-by-level ROOT-tree rebuild preserving every foreign entry, a staged-conflict
// refusal BEFORE update-ref, and an atomic prepared-index install under the standard
// index.lock after publication (the old add/backup/restore and per-path alignment dance is gone).
//
// Pendings: a git-level failed or skipped close commit is recorded and retried at the NEXT
// CLOSE of this cell only — `task open` commits nothing (R1). An intent for THIS close's
// commit is written BEFORE the publication attempt and removed on success (or on a refusal
// — a refusal is never retried), so a crash mid-commit leaves a retry behind. An
// unconfirmed-kill error BEFORE the intent write is not auto-retried; AFTER it, the entry
// is retried once the orphan flag is cleared. A crash BETWEEN the brief move (tasks.js) and
// core()'s first store write leaves NO pending entry: repeating the same close retries it.
//
// Close documents (§12): `declared` pins the checkpoint and knowledge files the close names;
// only changed ones join the commit, screened like tracked files but never retained.
//
// Pathspec safety: every cell-relative path sent to git carries `:(literal)` magic; stores keep the RAW path.
//
// Import direction: task-commit.js imports repository.js and task-pending.js; neither
// imports this file — no cycle. All git goes through repositoryDeps.gitCell; all fs access
// goes through the taskCommitDeps seam (task-pending.js) so tests can inject fakes.
import { join } from 'node:path';
import { cellDir, metaDir, isSafeShortName } from '../state.js';
import {
  repositoryDeps, cellCommitsMode, childCellNames,
  ensureCellGitignore, taskCommitGuards, taskCommitGate,
} from './repository.js';
import { haltIfKillUnconfirmed, GitTreeKillUnconfirmedError } from './orphan.js'; // refuseIfCellGitOrphanSuspected re-used by taskCommitGuards callers
import { changedDocuments } from './task-tree.js';
import {
  taskCommitDeps, setTaskCommitDeps, TASK_TRACK_LIMITS,
  lit, readJsonStore, writeJsonStore, sha256Of,
  presentInWorktreeOrIndex, ignoredSpecPaths,
  retryPendings, specVersions, pendingPath, buildTaskEntries, commitTaskSnapshot,
} from './task-pending.js';

// Re-exported through git.js's `export *` (explicit, so sibling star exports
// cannot collide; commitTaskSnapshot/buildTaskEntries live in task-pending.js).
export { taskCommitDeps, setTaskCommitDeps, TASK_TRACK_LIMITS, commitTaskSnapshot, buildTaskEntries };

// Service store lives under _meta/<address>/ — already gitignored project-wide
// (ensureProjectGitignore), so the tracking data itself never enters history.
const trackingPath = (address) => join(metaDir(address), 'task-tracking.json');

// The path-SHAPE rules shared by --track validation and pending-entry
// validation: everything taskTrackProblem checks EXCEPT the file-existence, regular-file
// and symlink rules (a pending entry may name a path absent from the worktree right now —
// the retry re-filters it against worktree+index below, fail-closed).
function pathShapeProblem(address, rawPath, allowManaged = false) {
  if (typeof rawPath !== 'string' || !rawPath) return 'the path must be a non-empty string';
  if (rawPath.length > TASK_TRACK_LIMITS.pathMax) return `the path is longer than ${TASK_TRACK_LIMITS.pathMax} characters`;
  if (rawPath.includes('\\')) return 'backslashes are not allowed — use forward slashes';
  if (rawPath.startsWith('/')) return 'the path is cell-relative and must not start with "/"';
  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (!isSafeShortName(seg)) return `the segment "${seg}" is not a safe name (no ".", "..", empty, or Windows-invalid names)`;
  }
  // allowManaged: pending entries legitimately name the brief's own tasks/
  // paths (that is exactly what a close commit takes); tracking refuses them.
  if (!allowManaged && (segments[0] === 'tasks' || segments[0] === '_meta')) return `"${segments[0]}/" is engine-managed (briefs, service data) and cannot be tracked`;
  if (childCellNames(address).includes(segments[0])) return `"${segments[0]}/" is a child cell — a parent task cannot track inside it`;
  return null;
}

const PIN_RE = /^[0-9a-f]{64}$/;

// The `--track <path>@<sha256>` pin (H5): a 64-hex sha256 the owner states as the exact
// baseline to bind (a file dirty at open cannot bind plainly — the pin is the owner's
// explicit confirmation of the baseline).
// Split an optional trailing `@<64 lowercase hex>` from a raw --track/--confirm value. The
// path part follows all the ordinary rules; the hash part must be the full 64-hex sha256
// or the whole value is refused. `hash` is null on the plain form.
export function splitTrackRef(rawPath) {
  const at = typeof rawPath === 'string' ? rawPath.lastIndexOf('@') : -1;
  if (at === -1) return { path: rawPath, hash: null, problem: null };
  const path = rawPath.slice(0, at);
  const hash = rawPath.slice(at + 1);
  if (!PIN_RE.test(hash)) return { path, hash: null, problem: 'the hash after "@" must be the file\'s full 64-character lowercase hex sha256' };
  if (!path) return { path, hash: null, problem: 'a pinned --track needs the file path before "@"' };
  return { path, hash, problem: null };
}

// null when `rawPath` is bindable to `address`, otherwise the refusal reason. Every rule
// fails closed: a path the engine cannot fully vouch for is never bound, because binding
// is the act that later lets task close commit that file.
export function taskTrackProblem(address, rawPath) {
  const { path, problem: pinProblem } = splitTrackRef(rawPath);
  if (pinProblem) return pinProblem;
  const shape = pathShapeProblem(address, path);
  if (shape) return shape;
  let st;
  try { st = taskCommitDeps.lstatSync(join(cellDir(address), ...path.split('/'))); } catch { return `no such file in the cell: ${path}`; }
  // lstat, not stat: a symlink must be refused outright (like memory.js) —
  // following it would commit content that lives somewhere else entirely.
  if (st.isSymbolicLink()) return `${path} is a symlink — symlinks cannot be tracked`;
  if (!st.isFile()) return `${path} is not a regular file`;
  return null;
}

// Record the open-time binding for one brief: for each validated path, the file's content
// sha256 AT OPEN. Called by `task open` after the brief write, inside the task mutex.
// Throws a plain Error on the first invalid path (the caller dies) or an fs hashing error.
export function bindTaskFiles(address, briefName, rawPaths) {
  const paths = [...new Set(rawPaths)];
  if (paths.length > TASK_TRACK_LIMITS.files) {
    throw new Error(`at most ${TASK_TRACK_LIMITS.files} files can be tracked per task (--track is repeatable)`);
  }
  const entries = paths.map((p) => {
    const { path, hash: pin, problem: pinProblem } = splitTrackRef(p);
    const shape = pinProblem || taskTrackProblem(address, p);
    if (shape) throw new Error(`--track "${p}" refused: ${shape}`);
    const full = join(cellDir(address), ...path.split('/'));
    const sha = sha256Of(full);
    if (pin && pin !== sha) {
      throw new Error(`--track "${p}" refused: content does not match the pinned hash (the current content hashes to ${sha})`);
    }
    if (!pin) {
      // H5: a file with uncommitted changes at open cannot be bound in the
      // plain form — the engine cannot attribute pre-existing changes to this
      // task. The owner's explicit `--track <path>@<sha256>` is the boundary.
      const dirty = repositoryDeps.gitCell(address, ['status', '--porcelain', '--untracked-files=all', '--', lit(path)]);
      haltIfKillUnconfirmed(address, dirty, `status (${path})`);
      // Fail closed: a git status that did not ANSWER (non-zero exit — not a
      // repository, a lock, a broken index) proves nothing about cleanliness,
      // and "empty output" on a failed call is not evidence of a clean file.
      // The plain bind is refused; the owner can pin the baseline explicitly.
      if (dirty.status !== 0) {
        throw new Error(`--track "${p}" refused: could not check for uncommitted changes (${path}) — git status exited ${dirty.status}${dirty.stderr ? `: ${String(dirty.stderr).trim()}` : ''}. To bind it anyway, pin the exact baseline explicitly: --track ${path}@${sha}`);
      }
      if ((dirty.stdout || '').trim()) {
        throw new Error(`--track "${p}" refused: ${path} has uncommitted changes at open — the engine cannot attribute pre-existing changes to this task. To bind it anyway, pin the exact baseline explicitly: --track ${path}@${sha}`);
      }
    }
    return pin ? { path, sha256: sha, pinned: true } : { path, sha256: sha };
  });
  const store = readJsonStore(trackingPath(address), { version: 1, tasks: {} });
  if (!store.tasks || typeof store.tasks !== 'object') store.tasks = {};
  if (entries.length) store.tasks[briefName] = entries;
  else delete store.tasks[briefName];
  writeJsonStore(trackingPath(address), { version: 1, tasks: store.tasks });
}

// Decide, for one tracked binding, whether the close commit may take it.
// Returns { path } to include, or a verdict object with kind/reason to drop
// (kind: 'unpublished' — nowhere to add it; 'ambiguous' — provenance unclear;
// 'unchanged' — sha-equal to open; 'unconfirmed' — the final bytes are not
// confirmed by this close). Confirming the FINAL bytes is the owner's job:
// the open-time hash proves only the baseline, so a changed file commits only
// when the close passed `--confirm <path>@<sha256-of-current-content>`
// (H7). Deletions cannot be confirmed by hash at all.
function screenTracked(address, entry, store, briefName, confirms = {}) {
  const segments = entry.path.split('/');
  const full = join(cellDir(address), ...segments);
  let stat = null;
  try { stat = taskCommitDeps.lstatSync(full); } catch { stat = null; }
  const ls = repositoryDeps.gitCell(address, ['ls-files', '--', lit(entry.path)]);
  haltIfKillUnconfirmed(address, ls, `ls-files (${entry.path})`);
  const inIndex = ls.status === 0 && (ls.stdout || '').trim().length > 0;
  if (!stat && !inIndex) {
    return { path: entry.path, kind: 'unpublished', reason: 'not in the worktree and not tracked by git' };
  }
  // Fail closed at close time too: the path EXISTS but is no longer a plain
  // regular file (a symlink swap, a directory) — its content is not what the
  // open-time hash vouched for, so it is never committed.
  if (stat && !stat.isFile()) {
    return { path: entry.path, kind: 'ambiguous', reason: 'replaced by a symlink/non-regular file at close' };
  }
  const inWorktree = !!stat;
  // Ambiguity (a): another STILL-OPEN task of this cell tracks the same file —
  // its close would also claim this change, so neither may. An entry retained
  // by an UNCONFIRMED refusal does not block (only a genuine co-tracker does).
  const other = Object.entries(store.tasks || {})
    .find(([name, list]) => name !== briefName && Array.isArray(list)
      && list.some((e) => e.path === entry.path && e.unconfirmed !== true));
  if (other) return { path: entry.path, kind: 'ambiguous', reason: `also tracked by open task "${other[0]}"` };
  // Ambiguity (b): the INDEX holds changes for this file that are not proven
  // to belong to this task. `git diff --cached --quiet` exit 1 covers both
  // staged==worktree and staged!=worktree; wt==1 && ix==0 remains the include
  // case. Any other exit status is a git error: fail closed, never commit.
  const wt = repositoryDeps.gitCell(address, ['diff', '--quiet', '--', lit(entry.path)]);
  haltIfKillUnconfirmed(address, wt, `diff --quiet (${entry.path})`);
  const ix = repositoryDeps.gitCell(address, ['diff', '--cached', '--quiet', '--', lit(entry.path)]);
  haltIfKillUnconfirmed(address, ix, `diff --cached --quiet (${entry.path})`);
  if (wt.status !== 0 && wt.status !== 1) {
    return { path: entry.path, kind: 'ambiguous', reason: `git could not compare versions (diff exited ${wt.status})` };
  }
  if (ix.status !== 0 && ix.status !== 1) {
    return { path: entry.path, kind: 'ambiguous', reason: `git could not compare versions (diff exited ${ix.status})` };
  }
  if (ix.status === 1) {
    return { path: entry.path, kind: 'ambiguous', reason: 'the index holds changes for this file that are not proven to belong to this task' };
  }
  // Unchanged since open: keep the spec minimal, but SAY so (a silent skip
  // would read as if the file were committed). An unhashable file is
  // fail-closed: dropped as ambiguous.
  let current = null;
  if (inWorktree) {
    try { current = sha256Of(full); } catch { current = null; }
    if (current === null) {
      return { path: entry.path, kind: 'ambiguous', reason: 'content could not be hashed at close' };
    }
    if (current === entry.sha256) return { path: entry.path, kind: 'unchanged' };
    // The content changed since open: the open-time hash proves only the
    // BASELINE, not the final bytes. Committing them needs the owner's
    // explicit --confirm of exactly the current content (H7).
    const confirmed = confirms[entry.path];
    if (confirmed === undefined) {
      return { path: entry.path, kind: 'unconfirmed', reason: `the final content is not confirmed by the close — pass --confirm ${entry.path}@${current} to commit it` };
    }
    if (confirmed !== current) {
      return { path: entry.path, kind: 'unconfirmed', reason: `the confirmed hash does not match the current content of ${entry.path} (it hashes to ${current})` };
    }
    return { path: entry.path }; // provenance: the owner's confirmation of these exact bytes
  }
  // Deleted (absent from the worktree but tracked in the index): a hash can
  // never confirm an absence — a deletion is never committed by a task close.
  return { path: entry.path, kind: 'unconfirmed', reason: 'deleted files cannot be confirmed with --confirm — commit the deletion by hand' };
}

// The honest "what stays uncommitted" list: every worktree/index change of the
// cell (`ls-files -m -o -d --exclude-standard`, cell-relative names) that this
// commit will NOT take and that is not a child cell's file. `-z` (NUL-separated)
// because `git status --porcelain` collapses whole untracked directories into
// one `dir/` line, and quoted names hide spaces. Sorted, capped, overflow marker.
function unboundDirty(address, spec, alsoExcluded = []) {
  const res = repositoryDeps.gitCell(address, ['ls-files', '-m', '-o', '-d', '--exclude-standard', '-z']);
  haltIfKillUnconfirmed(address, res, 'ls-files -m -o -d');
  if (res.status !== 0) return [];
  const inSpec = new Set([...spec, ...alsoExcluded]); // raw only: ls-files -z never emits pathspec magic
  const children = new Set(childCellNames(address));
  const names = (res.stdout || '').split('\0')
    .filter((p) => p && !inSpec.has(p) && !children.has(p.split('/')[0]));
  const sorted = [...new Set(names)].sort();
  if (sorted.length > 8) return [...sorted.slice(0, 8), `... and ${sorted.length - 8} more`];
  return sorted;
}

// A binding entry is exactly what bindTaskFiles wrote: an object with a
// string path and a string sha256. Anything else in a hand-edited store is
// dropped with a one-line diagnostic instead of reaching the screener. A
// flag `unconfirmed: true` is a retained UNCONFIRMED entry: it records that
// the owner must resolve the file by hand, but it does NOT block another
// task's close (only a genuinely co-tracked ambiguous binding does).
const validBindingEntry = (e) => !!e && typeof e === 'object' && typeof e.path === 'string' && typeof e.sha256 === 'string';
function sanitizeBinding(address, name, list) {
  const kept = list.filter(validBindingEntry);
  if (kept.length !== list.length) {
    console.error(`[agent-tree] dropped ${list.length - kept.length} malformed tracking entries for "${address}": tasks/${name}`);
  }
  return kept;
}

// The task-close commit under cell_commits=task. Callers (task done) hold the
// CELL mutex while calling this with cellMutexHeld: the second withCellMutex
// argument ('task', 'git') is only a lock-FILE LABEL — there is ONE _cell.mutex
// and withMutexAt is not re-entrant, so acquiring it again inside this body
// would deadlock. The fix works because the caller holds the cell mutex and
// passes cellMutexHeld, so this body skips re-acquisition and joins the commit
// under the git mutex only — the same cell→git order every commit uses. All
// OTHER callers keep the default, which takes the cell mutex here. `brief` is
// the bare brief name (no "tasks/" prefix).
export function commitTaskCell(address, message, { brief, cellMutexHeld = false, confirms = {}, declared = {} } = {}) {
  if (cellCommitsMode() !== 'task') return { result: 'skipped', reason: 'cell_commits=task is not active' };
  const body = () => {
    ensureCellGitignore(address);
    return repositoryDeps.withGitMutex(() => {
      const documents = changedDocuments(address, declared);
      return core(address, message, brief, { ...documents, ...confirms }, documents);
    });
  };
  try {
    return cellMutexHeld ? body() : repositoryDeps.withCellMutex(address, 'git', body);
  } catch (e) {
    if (!(e instanceof GitTreeKillUnconfirmedError)) throw e;
    console.error(`[agent-tree] ${e.message}`);
    return { result: 'failed', reason: e.message };
  }
}

// H1's pending retry machinery (versions snapshot, byte-identity + unchanged-
// index verification, attempt cap) lives in task-pending.js: retryPendings.

// Read-only access to the tracking store for callers outside the commit
// (tasks.js's --confirm pre-check): the {briefName: [entry]} tasks map, empty
// when the store is absent or unreadable. Never writes.
export function readTrackingStore(address) {
  const store = readJsonStore(trackingPath(address), { version: 1, tasks: {} });
  return (store && typeof store.tasks === 'object' && store.tasks) || {};
}

function core(address, message, brief, confirms, documents) {
  const storePath = trackingPath(address);
  const store = readJsonStore(storePath, { version: 1, tasks: {} });
  const tasks = (store && typeof store.tasks === 'object' && store.tasks) || {};
  // This brief's binding is screened FIRST, before anything is removed (H4):
  // refused ambiguous/unconfirmed entries are written BACK into the store
  // flagged `contested` (plus `unconfirmed: true` for H7 verdicts) so a
  // co-tracking task still sees the blocker; they never block another task
  // and are NEVER stale-pruned (they record that the owner must resolve by
  // hand). Only a clean screen consumes the binding; stale leftovers (entries
  // whose open brief no longer exists on disk) are pruned here too.
  const bound = Array.isArray(tasks[brief]) ? sanitizeBinding(address, brief, tasks[brief]) : [];
  const binding = [...bound, ...Object.keys(documents).filter((p) => !bound.some((e) => e.path === p)).map((path) => ({ path }))];
  for (const [name, list] of Object.entries(tasks)) {
    if (name === brief || !Array.isArray(list)) continue;
    tasks[name] = sanitizeBinding(address, name, list); // hand-edited junk never reaches the screener
    if (list.some((e) => !!e && e.contested === true)) continue; // contested: never pruned, never a silent release
    let exists = false;
    try { exists = taskCommitDeps.lstatSync(join(cellDir(address), 'tasks', name)).isFile(); } catch { exists = false; }
    if (!exists) {
      delete tasks[name];
      console.error(`[agent-tree] dropped a stale tracking binding for "${address}": tasks/${name} no longer exists`);
    }
  }
  writeJsonStore(storePath, { version: 1, tasks });

  const ambiguous = [];
  const unconfirmed = [];
  const unpublished = [];
  const unchanged = [];
  const tracked = [];
  for (const entry of binding) {
    const verdict = screenTracked(address, entry, { version: 1, tasks }, brief, confirms);
    if (verdict.kind === 'unpublished') unpublished.push(verdict);
    else if (verdict.kind === 'ambiguous') ambiguous.push(verdict);
    else if (verdict.kind === 'unchanged') unchanged.push(verdict.path);
    else if (verdict.kind === 'unconfirmed') unconfirmed.push(verdict);
    else tracked.push(verdict.path);
  }

  // The confirmation is re-checked at INTENT time: screening hashed the file,
  // but the intent write (and the publication that follows) happens later —
  // bytes that changed in between were never confirmed. A drifted (or now-
  // unhashable) confirmed path is dropped as unconfirmed (retained contested)
  // with the mismatch reason, exactly like an H7 refusal at screening time.
  for (let i = tracked.length - 1; i >= 0; i--) {
    const p = tracked[i];
    if (confirms[p] === undefined) continue; // only CONFIRMED paths re-check
    let current = null;
    try { current = sha256Of(join(cellDir(address), ...p.split('/'))); } catch { current = null; }
    if (current === confirms[p]) continue;
    tracked.splice(i, 1);
    unconfirmed.push({ path: p, kind: 'unconfirmed',
      reason: `${p} changed after its --confirm was screened — the confirmed bytes are no longer on disk (it now hashes to ${current ?? 'nothing'})` });
  }

  // Brief paths: the post-move record and the pre-move path each join only if
  // they exist in the worktree or the index (R4 — the `send --task` close).
  // H3: BEFORE joining, each brief path is checked for staged content (`git
  // diff --cached --quiet` exit 1) — the owner's staged version wins, so the
  // path is excluded and reported ambiguous; a staged done-record means the
  // report is NOT published. Any other diff status stays in the spec and
  // fails loudly in the publisher (fail closed).
  const spec = [];
  for (const rel of [`tasks/done/${brief}`, `tasks/${brief}`]) {
    if (!presentInWorktreeOrIndex(address, rel)) continue;
    // --ignore-submodules: cells never contain gitlinks (repoStateProblem
    // refuses them), so this reads the same staged delta — and keeps this
    // check's argv distinct from commitShared's diff gate.
    const ix = repositoryDeps.gitCell(address, ['diff', '--cached', '--quiet', '--ignore-submodules', '--', lit(rel)]);
    haltIfKillUnconfirmed(address, ix, `diff --cached --quiet (${rel})`);
    if (ix.status === 1) {
      ambiguous.push({ path: rel, kind: 'ambiguous', reason: 'the index holds staged changes for this brief — committing would discard them' });
      continue;
    }
    spec.push(rel);
  }
  spec.push(...tracked);
  for (const p of ignoredSpecPaths(address, spec)) {
    const si = spec.indexOf(p);
    if (si === -1) continue; // defensive: -z output is raw, but never splice(-1) (that would drop the LAST spec path)
    spec.splice(si, 1);
    const ti = tracked.indexOf(p);
    if (ti !== -1) tracked.splice(ti, 1); // trackedCommitted counts only paths that survive the ignore filter
    unpublished.push({ path: p, kind: 'unpublished', reason: 'hidden by .gitignore' });
  }

  // H4: refused BINDING entries keep their contested status in the store —
  // ambiguous ones restore with their open-time sha256 (they still block a
  // co-tracking task); unconfirmed ones restore flagged `unconfirmed: true`,
  // under the brief's own key. Only the refused entries are restored.
  const contested = ambiguous.filter((a) => bound.some((e) => e.path === a.path)).map((a) => a.path);
  const retained = [
    ...bound.filter((e) => contested.includes(e.path)).map((e) => ({ ...e, contested: true })),
    ...bound.filter((e) => unconfirmed.some((u) => u.path === e.path))
      .map((e) => ({ ...e, contested: true, unconfirmed: true })),
  ];
  if (retained.length) tasks[brief] = retained;
  else delete tasks[brief];
  writeJsonStore(storePath, { version: 1, tasks });

  const pendingStorePath = pendingPath(address);
  const { remaining, retried, expired, stopped } = retryPendings(address);
  const intent = { message, spec, attempts: 0, versions: specVersions(address, spec) };
  for (const p of tracked) intent.versions[p] = confirms[p];

  if (stopped) {
    console.error(`[agent-tree] pending retry stopped: ${stopped}`);
    writeJsonStore(pendingStorePath, { version: 1, commits: spec.length ? [...remaining, intent] : remaining });
    return { result: 'failed', reason: stopped, pendingRecorded: spec.length > 0 };
  }
  const stamp = (base, committed = tracked.length) => Object.assign(base, {
    ambiguous, unconfirmed: unconfirmed.map((u) => u.path), unconfirmedDetail: unconfirmed,
    unpublished, unchanged, contested,
    unboundDirty: unboundDirty(address, spec,
      [...unchanged, ...ambiguous.map((a) => a.path), ...unpublished.map((u) => u.path), ...unconfirmed.map((u) => u.path)]),
    retried, expiredPending: expired, trackedCommitted: committed,
  });
  const keepPending = (commits) => writeJsonStore(pendingStorePath, { version: 1, commits });
  const recordIntent = () => keepPending([...remaining, intent]);

  if (spec.length === 0) {
    keepPending(remaining);
    return stamp({ result: 'empty' }, 0);
  }
  // Guards (orphan refusal, skip reasons, detached/ignored notes): a skip is
  // recorded as a pending intent, exactly like the old commitShared skip path.
  const guard = taskCommitGuards(address);
  if (guard) {
    recordIntent();
    return stamp({ ...guard, pendingRecorded: true });
  }
  // Read-only gate BEFORE the intent write: 'empty' records nothing; an
  // infrastructure error here is retryable, so it records the pending intent.
  const gate = taskCommitGate(address, ['--', ...spec.map(lit)], 'commitTaskCell');
  if (gate && gate.result === 'empty') {
    keepPending(remaining);
    return stamp({ result: 'empty' }, 0);
  }
  if (gate) { recordIntent(); return stamp({ ...gate, pendingRecorded: true }); } // infrastructure: intent stays
  // Read the confirmed bytes NOW — the publisher gets the exact buffers, never
  // paths to re-read at commit time. A read failure here is infrastructure
  // (retryable): the intent stays recorded. A CONFIRMED path that can no
  // longer be read as a regular file is a REFUSAL (never a deletion, never a
  // pending — a retry would publish bytes the owner never confirmed); the
  // data stays with the user: the owner commits by hand or re-confirms.
  let built;
  try {
    built = buildTaskEntries(address, spec, confirms, brief);
  } catch (e) {
    recordIntent();
    return stamp({ result: 'failed', pendingRecorded: true, reason: `could not read the confirmed bytes for publication (${e.message})` });
  }
  if (built.refusal) {
    const refusedPath = built.refusal.reason.match(/for (.+?) \(/)?.[1];
    return stamp(built.refusal, tracked.filter((p) => p !== refusedPath).length);
  }
  const entries = built.entries;
  for (const e of entries) {
    if (e.remove || confirms[e.path] === undefined || e.sha256 === confirms[e.path]) continue;
    console.error(`[agent-tree] commitTaskCell("${address}"): the confirmed content of ${e.path} changed before publication — the data stays with the user; the owner commits by hand or closes the next task with a fresh --confirm.`);
    return stamp({ result: 'failed', refused: true,
      reason: `the confirmed content changed — refusing to publish unconfirmed bytes (${e.path})` },
      tracked.filter((p) => p !== e.path).length);
  }
  // Intent BEFORE the attempt (item 12): a crash mid-commit leaves the retry
  // behind; success removes it (H1: the intent records each spec path's hash).
  recordIntent();
  let outcome;
  try {
    // Plumbing publication: hash-object --stdin --path, level-by-level mktree,
    // commit-tree, then ONE atomic update-ref HEAD (index untouched until here).
    outcome = commitTaskSnapshot(address, message, entries, { fnName: 'commitTaskCell' });
  } catch (e) {
    if (!(e instanceof GitTreeKillUnconfirmedError)) throw e;
    outcome = { result: 'failed', reason: e.message, pendingRecorded: true };
  }
  if (outcome.result === 'failed' && (outcome.refused || outcome.undetermined)) {
    // Refusal (unborn HEAD, non-UTF-8 name, staged conflict, stale index,
    // unreadable confirmed bytes) or an UNDETERMINED publication (update-ref
    // kill unconfirmed): the intent is removed — no retry. A TEMPORARILY
    // BUSY index is NOT here: it stays a pending for the next close.
    keepPending(remaining);
  } else if (outcome.result === 'failed' || outcome.result === 'skipped') {
    outcome.pendingRecorded = true;
  } else {
    keepPending(remaining);
    // The publisher owned publication AND the index install (task-tree.js
    // phases 1-2). The only residual is PUBLISHED-BUT-UNALIGNED: outcome
    // 'committed' with `unaligned` set and the per-path manual-command
    // diagnostic already printed by the publisher — the commit is NEVER
    // retried. An unconfirmed kill during publish/install keeps 'committed'
    // (published is published) with its own diagnostic.
    if (outcome.result === 'committed' && outcome.unaligned && outcome.unaligned.length) {
      console.error(`[agent-tree] commitTaskCell("${address}"): index not aligned for: ${outcome.unaligned.join(', ')} — see the diagnostics above`);
    }
  }
  return stamp(outcome);
}
