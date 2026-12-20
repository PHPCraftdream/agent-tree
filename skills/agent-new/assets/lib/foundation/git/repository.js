import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative as pathRelative } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { projectDir, AGENTS_ROOT, cellDir, META_ROOT, CONFIG_PATH, toGlobPath, writeJsonAtomic, sleepMs } from '../state.js';
import { withCellMutex, withGitMutex } from '../../coordination/locks-core.js';
import { gitCell } from './runner.js';
import { refuseIfCellGitOrphanSuspected, haltIfKillUnconfirmed, GitTreeKillUnconfirmedError } from './orphan.js';

// Injectable seams: gitCell (the supervised runner), the locks, the project
// dir, plus fs seams (realpath; lstat/readFile for the task snapshot builder
// and writeFile/unlink for the task publisher's outside-the-repo blob temp
// files — see task-tree.js) so tests can fake each one.
export const repositoryDeps = {
  gitCell, withCellMutex, withGitMutex, projectDir, realpath: (p) => realpathSync.native(p),
  lstat: (p) => lstatSync(p), readFile: (p) => readFileSync(p), writeFile: (p, b, opts) => writeFileSync(p, b, opts),
  unlink: (p) => unlinkSync(p), rename: (a, b) => renameSync(a, b), // the prepared-index atomic install (task-tree.js)
};

// Task-path blob hashing (lives beside the writeFile/unlink seams; task-tree's
// publisher is the only caller). Blobs are hashed AS GIT WOULD STORE THEM:
// `hash-object -w --stdin --path <cell-relative-path>` applies
// .gitattributes/core.autocrlf as if the bytes lived at the repo path. Bytes
// travel as base64 (cfg.stdinB64) under the Windows ~32K env ceiling; larger
// blobs fall back to a UNIQUE temp file in the OS tmpdir (OUTSIDE the
// repository), written exclusively (0600) and deleted at once.
const STDIN_BLOB_MAX = 12_000;
let blobTempCounter = 0;
// Every id git answers with is validated: empty or non-hex output is an
// infrastructure failure. 40-hex (sha1) or 64-hex (sha256 repos) accepted.
const GIT_OID_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// Returns the blob id, or { result: 'failed', reason } (infrastructure — the
// caller records a pending; never a refusal).
export function hashBlob(address, rootRel, cellRel, blob) {
  const gitRun = (args, label, opts) => {
    const res = repositoryDeps.gitCell(address, args, opts);
    haltIfKillUnconfirmed(address, res, `${args[0]} (${label})`);
    return res;
  };
  const finishHash = (hashed) => {
    if (hashed.status !== 0) return { result: 'failed', reason: `git hash-object failed for ${rootRel} (status=${hashed.status}): ${(hashed.stderr || '').trim()}` };
    const blobId = (hashed.stdout || '').trim();
    if (!GIT_OID_RE.test(blobId)) return { result: 'failed', reason: `git hash-object did not answer a 40/64-hex blob id for ${rootRel}: ${JSON.stringify(blobId.slice(0, 80))}` };
    return blobId;
  };
  if (blob.length <= STDIN_BLOB_MAX) {
    return finishHash(gitRun(['hash-object', '-w', '--stdin', '--path', cellRel], `hash-object (${rootRel})`, { stdinB64: blob }));
  }
  const tmp = join(tmpdir(), `agent-tree-blob-${process.pid}-${blobTempCounter++}-${randomBytes(6).toString('hex')}`);
  try {
    repositoryDeps.writeFile(tmp, blob, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    return { result: 'failed', reason: `could not stage ${rootRel} for hashing (${err.message})` };
  }
  try {
    return finishHash(gitRun(['hash-object', '-w', '--path', cellRel, '--', tmp], `hash-object (${rootRel})`));
  } finally {
    try { repositoryDeps.unlink(tmp); } catch { /* best effort */ }
  }
}

const PROJECT_GITIGNORE_MARKER = '# agent-tree: cell bookkeeping (auto-maintained — do not hand-edit below)';

// Local runtime/session-state directories of coding CLIs an agent might invoke
// from inside a cell — researched, not guessed: rush (rush.db/locks/logs at
// cwd), Codex (.codex/), Gemini (.gemini/), OpenCode (.opencode/); .crush/ and
// .dsh/ listed defensively. NOT the backend contract (backends/README.md stays
// generic); grows as tools are observed, like any .gitignore template naming
// node_modules/. `.claude/` is deliberately absent: meant to be COMMITTED
// (settings.json, skills/), and its history lives in ~/.claude/projects/ —
// ignoring it would discard memory, not clutter.
const KNOWN_TRANSIENT_TOOL_DIRS = ['.rush/', '.crush/', '.codex/', '.gemini/', '.opencode/', '.dsh/'];

// Git states that make a commit unsafe until the owner finishes them. The
// file name is looked up inside the git dir of the current worktree.
const IN_PROGRESS_STATES = [
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
];

// One stderr line per reason per process (one CLI command = one process); a repeating reason would bury the output.
const noted = new Set();
export function noteOnce(key, message) {
  if (noted.has(key)) return;
  noted.add(key);
  console.error(message);
}
export function resetGitNotes() { noted.clear(); }

export function ensureProjectGitignore() {
  const path = join(repositoryDeps.projectDir, '.gitignore');
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const relSegments = pathRelative(repositoryDeps.projectDir, AGENTS_ROOT);
  const relAgentsRoot = relSegments && !relSegments.startsWith('..') ? toGlobPath(relSegments) : '.agents';
  const requiredLines = [
    // Service data: passports, dialogs, run records, cost journal, tree config, locks.
    // The engine never commits it; an owner's `git add -A` must not publish it.
    `${relAgentsRoot}/_meta/`,
    // A nested repo's own .git dir. Harmless now (cells no longer have one);
    // kept so an old nested .git never leaks into the project's history.
    `${relAgentsRoot}/**/.git/`,
    `${relAgentsRoot}/_meta/**/locks/`,
    // writeJsonAtomic's tmp-<pid> sibling (passport.json.tmp-1234,
    // config.json.tmp-1234) outlives a hard kill between the write and the
    // rename. _meta/ is tracked by the PROJECT's own git, so this belongs here.
    `${relAgentsRoot}/**/*.tmp-*`,
    // Round 18: cellGitOrphanSuspectedPath()'s local process-safety marker
    // (a possibly-still-alive git tree-kill flag) — _meta/ is tracked by the
    // PROJECT's own git, so without this it could get committed and then
    // permanently block that cell in every OTHER checkout, where the
    // original orphaned process never existed.
    `${relAgentsRoot}/_meta/**/.git-suspected-orphan`,
    // A cell's own .git moved aside by the format 2 -> 3 migration: history
    // kept for archaeology, never part of the project's history.
    `${relAgentsRoot}/_meta/**/legacy-cell.git/`,
    ...KNOWN_TRANSIENT_TOOL_DIRS,
  ];
  if (!existing.includes(PROJECT_GITIGNORE_MARKER)) {
    const block = ['', PROJECT_GITIGNORE_MARKER, ...requiredLines, ''].join('\n');
    writeJsonAtomic(path, existing.replace(/\n*$/, '\n') + block);
    return;
  }
  // Marker already present (an older engine build) — idempotently append only
  // the lines this build additionally requires (whole-line match: `.agents/_meta/`
  // is a substring of `.agents/_meta/**/locks/`, so a substring test would never append it).
  const present = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const missing = requiredLines.filter((line) => !present.has(line));
  if (missing.length === 0) return;
  writeJsonAtomic(path, existing.replace(/\n*$/, '\n') + missing.join('\n') + '\n');
}

// The cell's own .gitignore: a tool run from inside a cell must not commit its
// runtime state into the project's history. Never overwrites an existing file
// (a human or a backend may have written a more specific one); only appends
// the *.tmp-* rule an older engine did not write.
export function ensureCellGitignore(address) {
  const ignore = join(cellDir(address), '.gitignore');
  if (existsSync(ignore)) {
    const existing = readFileSync(ignore, 'utf8');
    if (!existing.includes('*.tmp-*')) writeJsonAtomic(ignore, existing.replace(/\n*$/, '\n') + '*.tmp-*\n');
    return;
  }
  // *.tmp-*: writeJsonAtomic's tmp-<pid> sibling for tasks/*.md (writeTaskBrief,
  // follow-ups, task done) outlives a hard kill between the write and the
  // rename — without this, the cell's `add -A` sweeps that partial file into
  // the project's permanent history.
  writeJsonAtomic(ignore, [...KNOWN_TRANSIENT_TOOL_DIRS, '*.tmp-*'].join('\n') + '\n');
}

// Loud, not fatal, same posture as before: a birth already paid for a backend
// call, and failing the whole command over a git hiccup would discard that.
// Names the failing step, so a failure is not reported much later as an
// unexplained "commit FAILED" somewhere else.
export function gitCellChecked(address, cmdArgs, label) {
  refuseIfCellGitOrphanSuspected(address);
  const res = repositoryDeps.gitCell(address, cmdArgs);
  haltIfKillUnconfirmed(address, res, `${cmdArgs[0]} (${label})`);
  if (res.status !== 0) {
    console.error(`[agent-tree] git ${cmdArgs[0]} failed while ${label} for "${address}" (status=${res.status}): ${(res.stderr || '').trim()}`);
  }
  return res;
}

// --- Shared project repository ----------------------------------------------
//
// Every cell is a plain folder of the PROJECT's git repository (the one at
// projectDir). git runs with the cell as cwd, so it finds that repository, and
// every add/commit is scoped to the cell by a pathspec: `.` (the cell) minus
// each direct child cell, which commits its own history. `commit --only` takes
// only those paths, so a path the owner staged elsewhere stays staged. The
// engine never creates a repository, never writes the owner's repo config
// (identity is per invocation, see gitCell), and never force-adds.

// `cell_commits` from _meta/config.json. `current` (default): commit on the
// checked-out branch. `task`: per-turn commits are DEFERRED — nothing commits
// each turn; a task's own brief files commit when that task closes, scoped to
// its two paths (pre-move tasks/<name>, post-move tasks/done/<name>). `off`:
// no git call at all; files stay for the owner.
// Read raw here so the git layer does not depend on the coordination reader.
// A value the engine does not know, or an unreadable config, counts as `off`:
// a commit the owner did not ask for is worse than a commit that waits.
export function cellCommitsMode() {
  if (!existsSync(CONFIG_PATH)) return 'current';
  let value;
  try { value = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')).cell_commits; }
  catch {
    noteOnce('config', `[agent-tree] ${CONFIG_PATH} cannot be read: cell commits are skipped until it is fixed.`);
    return 'off';
  }
  if (value === undefined) return 'current';
  if (value === 'current' || value === 'task' || value === 'off') return value;
  noteOnce('config', `[agent-tree] cell_commits in ${CONFIG_PATH} is ${JSON.stringify(value)}, not current, task or off: cell commits are skipped.`);
  return 'off';
}

// Direct child cells of `address`: subdirectories of the cell that own a
// passport. They live physically inside the parent's folder, so the parent's
// pathspec must exclude them or the parent's commit would carry their files.
export function childCellNames(address) {
  let entries;
  try { entries = readdirSync(cellDir(address), { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isDirectory() && existsSync(join(META_ROOT, ...address.split('/'), e.name, 'passport.json')))
    .map((e) => e.name);
}

// Pathspec for every engine add/diff/commit of one cell. Relative to the cell
// (git's cwd), so `.` is the cell and `:(exclude)` removes its children.
export function cellPathspec(address) {
  return ['--', '.', ...childCellNames(address).map((name) => `:(exclude)${name}`)];
}

export function samePath(a, b, platform = process.platform) {
  const norm = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const fold = (p) => (platform === 'win32' ? p.toLowerCase() : p);
  return fold(norm(a)) === fold(norm(b));
}

function realProjectDir() {
  try { return repositoryDeps.realpath(repositoryDeps.projectDir); } catch { return repositoryDeps.projectDir; }
}

function errText(res) { return (res.stderr || '').trim(); }

// null when the project folder is the repository git finds from this cell,
// otherwise the reason. A .git in the project is required, so git can never
// walk up into a repository the project does not own (a home-folder dotfiles
// repo, say) and commit there.
function projectRepoProblem(address) {
  if (!existsSync(join(repositoryDeps.projectDir, '.git'))) return 'the project folder is not a git repository';
  const top = repositoryDeps.gitCell(address, ['rev-parse', '--show-toplevel']);
  haltIfKillUnconfirmed(address, top, 'rev-parse --show-toplevel');
  if (top.status !== 0) return `git could not resolve the project repository from "${address}" (${errText(top)})`;
  const found = (top.stdout || '').trim();
  if (!samePath(found, repositoryDeps.projectDir) && !samePath(found, realProjectDir())) {
    return `git finds the repository ${found} from "${address}", not the project folder`;
  }
  return null;
}

// null when the project repository is in a state the engine must not commit
// into right now (a conflict in progress, or unmerged/gitlink cell paths).
// Read-only, and run before ANY add or commit: the repository the cell resolves
// to may be mid-operation, or the cell has unmerged paths (an add would resolve
// the owner's conflict with its markers still in the file). Also used by the
// format 2 -> 3 migration: a nested repo can be mid-merge too.
export function unsafeIndexState(address) {
  const dirRes = repositoryDeps.gitCell(address, ['rev-parse', '--absolute-git-dir']);
  haltIfKillUnconfirmed(address, dirRes, 'rev-parse --absolute-git-dir');
  if (dirRes.status !== 0) return { key: `state:${address}`, message: `git could not report the state of the repository (${errText(dirRes)})` };
  const gitDir = (dirRes.stdout || '').trim();
  const op = IN_PROGRESS_STATES.find(([file]) => existsSync(join(gitDir, file)));
  if (op) return { key: `op:${address}`, message: `the git repository is in the middle of a ${op[1]}` };
  const unmerged = repositoryDeps.gitCell(address, ['ls-files', '-u', ...cellPathspec(address)]);
  haltIfKillUnconfirmed(address, unmerged, 'ls-files -u');
  if (unmerged.status !== 0) return { key: `index:${address}`, message: `git could not list the index entries of "${address}" (${errText(unmerged)})` };
  if ((unmerged.stdout || '').trim()) return { key: `unmerged:${address}`, message: `"${address}" has unmerged paths (a conflict is not resolved yet)` };
  return null;
}

function repoStateProblem(address) {
  const unsafe = unsafeIndexState(address);
  if (unsafe) return unsafe;
  const spec = cellPathspec(address);
  const stage = repositoryDeps.gitCell(address, ['ls-files', '-s', ...spec]);
  haltIfKillUnconfirmed(address, stage, 'ls-files -s');
  const gitlinks = (stage.stdout || '').split('\n').filter((l) => l.startsWith('160000 ')).map((l) => l.split('\t')[1]);
  if (gitlinks.length) {
    const home = toGlobPath(pathRelative(repositoryDeps.projectDir, cellDir(address)));
    return { key: `gitlink:${address}`, message: `the project index records a nested repository (gitlink) at ${gitlinks.map((p) => `${home}/${p}`).join(', ')}. Run "git rm --cached -r --ignore-unmatch <path>" in the project, then commit that removal yourself` };
  }
  return null;
}

// Why the engine must not commit `address` right now, or null. The caller
// prints the reason once and returns without touching the index.
function skipReason(address) {
  if (existsSync(join(cellDir(address), '.git'))) {
    return { key: `legacy:${address}`, message: `"${address}" still has its own .git (the layout before the shared git): the engine does not commit to it. Run "migrate" to move that history aside and make the cell a plain folder.` };
  }
  const repo = projectRepoProblem(address);
  if (repo) return { key: 'no-repo', message: `${repo}: cell commits are skipped and files stay uncommitted for the owner. The engine never creates a repository in your project.` };
  const state = repoStateProblem(address);
  if (state) return { key: state.key, message: `${state.message}: the engine commit for "${address}" is skipped and the index is left alone; the next turn commits again once this is resolved.` };
  return null;
}

// Files the owner's .gitignore hides from the cell's commit. Reported, never
// force-added.
function ignoredCellFiles(address) {
  const names = ['charter.md', 'notes', 'tasks'].filter((n) => existsSync(join(cellDir(address), n)));
  if (names.length === 0) return [];
  const res = repositoryDeps.gitCell(address, ['check-ignore', '--', ...names]);
  haltIfKillUnconfirmed(address, res, 'check-ignore');
  if (res.status !== 0) return []; // 1: nothing ignored; 128: the add below reports it
  return (res.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

// git add/commit on the shared index. index.lock held by the owner's own git is retried with the runner's backoff; then the caller reports it.
// CURRENT-PATH ONLY: the task path (cell_commits=task) must never retry a
// real-index write blindly — a 300/900ms re-run of update-index could
// overwrite a freshly-completed foreign staged entry — so its publication
// prepares a private index copy instead (task-tree.js phases 1-2) and never
// routes any real-index write through this loop.
export function runIndexed(address, args, label) {
  let res = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) sleepMs(attempt === 1 ? 300 : 900);
    res = repositoryDeps.gitCell(address, args);
    haltIfKillUnconfirmed(address, res, label);
    if (res.status === 0 || !/index\.lock/.test(res.stderr || '')) return res;
  }
  return res;
}

// The task-path safety prefix, exported for the task-commit/task-pending
// callers (they orchestrate guards → gate → commitTaskSnapshot themselves so
// the pending bookkeeping can distinguish refusals from infrastructure
// failures): the orphan refusal, the skip reasons and the detached-HEAD and
// ignored-file notes. Returns null to proceed, or { result: 'skipped',
// reason } — the same shape and wording commitShared has always produced.
export function taskCommitGuards(address) {
  refuseIfCellGitOrphanSuspected(address);
  const reason = skipReason(address);
  if (reason) {
    noteOnce(reason.key, `[agent-tree] ${reason.message}`);
    return { result: 'skipped', reason: reason.message };
  }
  const head = repositoryDeps.gitCell(address, ['symbolic-ref', '-q', 'HEAD']);
  haltIfKillUnconfirmed(address, head, 'symbolic-ref HEAD');
  if (head.status === 1) {
    noteOnce(`detached:${address}`, `[agent-tree] the project repository is on a detached HEAD: "${address}" is committed there anyway, and a later checkout can leave those commits unreferenced.`);
  }
  const ignored = ignoredCellFiles(address);
  if (ignored.length) {
    noteOnce(`ignored:${address}`, `[agent-tree] the project .gitignore hides ${ignored.join(', ')} of "${address}": the engine does not force-add them, so they are not committed. Un-ignore them if they should be kept.`);
  }
  return null;
}

// The task-path READ-ONLY empty gate: nothing is written and no intent is
// recorded when it says so. `git diff --quiet HEAD -- <paths>` (0 = no tracked
// changes) plus `git ls-files --others --exclude-standard -- <paths>` (untracked
// additions the commit will include); both empty → { result: 'empty' }; a git
// error → { result: 'failed', ... } (recorded as pending by the caller — it is
// infrastructure, never a refusal). An UNBORN HEAD (rev-parse --verify -q HEAD
// fails) is deliberately NOT gated here: the gate treats it as non-empty and
// the snapshot publisher (task-tree.js) produces the clean refusal, so the
// reason always comes from the one place that would have published.
export function taskCommitGate(address, spec = cellPathspec(address), fnName = 'commitTaskCell') {
  const verify = repositoryDeps.gitCell(address, ['rev-parse', '--verify', '-q', 'HEAD']);
  haltIfKillUnconfirmed(address, verify, 'rev-parse --verify HEAD');
  if (verify.status !== 0) return null; // UNBORN HEAD: not gated here — the publisher produces the clean refusal
  const headDiff = repositoryDeps.gitCell(address, ['diff', '--quiet', 'HEAD', ...spec]);
  haltIfKillUnconfirmed(address, headDiff, 'diff --quiet HEAD');
  if (headDiff.status === 1) return null; // tracked changes: the commit will carry them
  if (headDiff.status !== 0) {
    console.error(`[agent-tree] ${fnName}("${address}"): git diff HEAD failed (status=${headDiff.status}): ${errText(headDiff)}`);
    return { result: 'failed', reason: `git could not compare against HEAD (diff exited ${headDiff.status})` };
  }
  const others = repositoryDeps.gitCell(address, ['ls-files', '--others', '--exclude-standard', ...spec]);
  haltIfKillUnconfirmed(address, others, 'ls-files --others');
  if (others.status !== 0) {
    console.error(`[agent-tree] ${fnName}("${address}"): git ls-files failed (status=${others.status}): ${errText(others)}`);
    return { result: 'failed', reason: `git could not list untracked paths (ls-files exited ${others.status})` };
  }
  if ((others.stdout || '').trim()) return null; // untracked spec paths: the commit will include them
  return { result: 'empty' };
}

// The commit itself for the WHOLE-CELL callers (commitCell, initCellGit — the
// current/off paths, byte-identical to the historical sequence). Callers hold
// the cell mutex and the project git mutex. The outcome is RETURNED, never
// guessed: 'committed', 'empty', 'skipped', 'failed'. The cell_commits=task
// path does NOT come through here: it publishes its confirmed snapshot via
// plumbing (taskCommitGuards + taskCommitGate + commitTaskSnapshot in
// task-commit.js/task-pending.js/task-tree.js) and never writes the user's
// index before the atomic publication.
export function commitShared(address, message, spec = cellPathspec(address), fnName = 'commitCell') {
  const guard = taskCommitGuards(address);
  if (guard) return guard; // skipped (same shape and wording as always)
  // Only the add/diff/commit spec is scoped; the safety reads in the guards
  // (skipReason, ignoredCellFiles, ls-files) keep the FULL cell pathspec —
  // conservative and correct, though the task path no longer comes through.
  const add = runIndexed(address, ['add', '-A', ...spec], 'add -A');
  if (add.status !== 0) {
    console.error(`[agent-tree] ${fnName}("${address}"): git add -A failed (status=${add.status}): ${errText(add)}`);
    return { result: 'failed', reason: `git add -A failed (status=${add.status}): ${errText(add)}` };
  }
  // exit 0 iff nothing of THIS cell is staged: an ordinary no-change turn.
  const diff = repositoryDeps.gitCell(address, ['diff', '--cached', '--quiet', ...spec]);
  haltIfKillUnconfirmed(address, diff, 'diff --cached --quiet');
  if (diff.status === 0) return { result: 'empty' };
  if (diff.status !== 1) {
    console.error(`[agent-tree] ${fnName}("${address}"): git diff failed (status=${diff.status}): ${errText(diff)}`);
    return { result: 'failed', reason: `git diff failed (status=${diff.status}): ${errText(diff)}` };
  }
  const res = runIndexed(address, ['commit', '--only', '-q', '-m', message, ...spec], 'commit');
  if (res.status !== 0) {
    console.error(`[agent-tree] ${fnName}("${address}"): git commit FAILED after retries; git says: ${errText(res)}`);
    return { result: 'failed', reason: `git commit failed: ${errText(res)}` };
  }
  return { result: 'committed' };
}

// Birth: the cell's files join the project history with the birth commit.
// Loud, not fatal (a birth already paid for a backend call); the durable
// marker written before a throw is what blocks the next attempt.
export function initCellGit(address, { isBirth = false } = {}) {
  try {
    refuseIfCellGitOrphanSuspected(address);
    ensureCellGitignore(address);
    ensureProjectGitignore();
    // cell_commits=task: NO birth commit at all (R7). Committing the whole cell
    // at birth would sweep in whatever owner or foreign edits happen to sit in
    // the folder at that moment — exactly the capture task mode exists to
    // prevent. The gitignores above still run (they are hygiene, not history);
    // the cell first enters the project history at its FIRST task close, whose
    // pathspec proves provenance. One-time note so the owner is never left
    // guessing why `git log` has no birth commit.
    if (cellCommitsMode() === 'task') {
      noteOnce(`task-birth:${address}`, `[agent-tree] cell_commits=task: no birth commit for "${address}" — the cell first enters the project history when its first task closes ("task done").`);
      return;
    }
    if (!isBirth || cellCommitsMode() === 'off') return;
    repositoryDeps.withCellMutex(address, 'git', () => {
      repositoryDeps.withGitMutex(() => commitShared(address, 'birth: initial charter'));
    });
  } catch (e) {
    if (!(e instanceof GitTreeKillUnconfirmedError)) throw e;
    console.error(`[agent-tree] ${e.message}`);
  }
}

// Serialized per cell by withCellMutex, and per tree by withGitMutex: all cells
// share one index, so a per-cell lock alone would let two cells collide on
// index.lock or stage each other's paths. Lock order is always cell, then git.
// A still-failing commit is reported loudly but is NOT fatal — the turn's
// answer must still reach its caller. This is also the salvage path after a
// failed turn (wake()'s postCall), so it stays scoped to the cell's paths.
// In task mode this intentionally defers (skips with a one-time note): the
// per-turn, failed-turn salvage, session-lifecycle session-new and retire,
// area-handoff and handoff owner-map retries all go through here (session
// close/compact import commitCell but never call it), and under
// cell_commits=task the whole-cell cadence is replaced by
// task-scoped commits at task close. Nothing is lost — memory is on disk —
// and a later task close or the owner's manual git commit picks it up.
// Birth also defers in task mode: initCellGit above. The task-scoped commit
// itself lives in task-commit.js (commitTaskCell) — this file never imports
// it, so the dependency direction stays one-way.
// cellMutexHeld: withCellMutex's second argument is only a lock-FILE LABEL
// ('task', 'git') — there is ONE _cell.mutex and withMutexAt is not
// re-entrant, so a caller that already holds the cell mutex (`task done`,
// for the whole read-compute-move-commit section so the binding read and the
// brief move stay atomic with the commit) must not acquire it again. It calls
// this with cellMutexHeld: true and the wrapper is skipped; the inner body
// (orphan refusal, gitignore, git mutex → commitShared) runs directly. Every
// other caller keeps the default, which takes the cell mutex here. Lock order
// stays cell → git.
export function commitCell(address, message, { cellMutexHeld = false } = {}) {
  if (cellCommitsMode() === 'off') return;
  if (cellCommitsMode() === 'task') {
    noteOnce(`task-deferred:${address}`, `[agent-tree] cell_commits=task: the whole-cell commit for "${address}" is deferred — cell memory is already saved on disk; the change is committed when a task of this cell is closed, or by the owner's manual git commit.`);
    return;
  }
  const body = () => {
    try {
      refuseIfCellGitOrphanSuspected(address);
      ensureCellGitignore(address);
      repositoryDeps.withGitMutex(() => commitShared(address, message));
    } catch (e) {
      if (!(e instanceof GitTreeKillUnconfirmedError)) throw e;
      console.error(`[agent-tree] ${e.message}`);
    }
  };
  if (cellMutexHeld) return body();
  return repositoryDeps.withCellMutex(address, 'git', body);
}

// Task-scoped commit under cell_commits=task moved to task-commit.js: binding,
// ambiguity screening, dynamic pathspec and pending-commit retries are one
// concern, and repository.js stays the shared-machinery module (commitShared
// is exported for it). turnCommitCell stays here.
// Per-turn entry point (wake()'s post-call and failed-turn salvage commit
// default). In task mode the automatic per-turn cell commit is skipped with a
// one-time note — the same deferral commitCell applies, named for the turn so
// the note reads unambiguously. current/off behave exactly as commitCell.
export function turnCommitCell(address, message) {
  if (cellCommitsMode() === 'task') {
    noteOnce(`task-turn:${address}`, `[agent-tree] cell_commits=task: this turn's automatic cell commit for "${address}" is skipped — memory is saved on disk; the change commits when a task of this cell is closed ("task done") or by a manual git commit.`);
    return;
  }
  return commitCell(address, message);
}
