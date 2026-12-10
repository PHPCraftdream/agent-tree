import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative as pathRelative } from 'node:path';
import { projectDir, AGENTS_ROOT, cellDir, META_ROOT, CONFIG_PATH, toGlobPath, writeJsonAtomic, sleepMs } from '../state.js';
import { withCellMutex, withGitMutex } from '../../coordination/locks-core.js';
import { gitCell } from './runner.js';
import { refuseIfCellGitOrphanSuspected, haltIfKillUnconfirmed, GitTreeKillUnconfirmedError } from './orphan.js';

export const repositoryDeps = { gitCell, withCellMutex, withGitMutex, projectDir, realpath: (p) => realpathSync.native(p) };

const PROJECT_GITIGNORE_MARKER = '# agent-tree: cell bookkeeping (auto-maintained — do not hand-edit below)';

// Local runtime/session-state directories of coding CLIs an agent might
// invoke from inside a cell — researched, not guessed: rush (rush.db/
// locks/logs at cwd), Codex (project .codex/config.toml), Gemini
// (.gemini/storage/ session data), OpenCode (.opencode/opencode.db).
// `.crush/` and `.dsh/` are mostly global XDG dirs today, listed
// defensively — ignoring a directory that's never created costs nothing.
// This is NOT the backend contract (backends/README.md), which stays
// generic and names no tool: this is the opposite kind of list — concrete,
// named, growing as tools are observed, like any language's own .gitignore
// template naming node_modules/.
//
// `.claude/` is deliberately absent: meant to be COMMITTED (settings.json,
// skills/), and conversation history lives in ~/.claude/projects/, not
// here. Ignoring it would discard memory, not clutter.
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

// One stderr line per reason per process (one CLI command = one process).
// A reason that repeats on every commit of one command would bury the output.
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
  // Marker already present (a project on an older engine build, before
  // some of requiredLines existed) — append whatever this build
  // additionally requires, idempotently, without touching or reordering
  // anything already there.
  // Whole-line match: `.agents/_meta/` is a substring of `.agents/_meta/**/locks/`, so
  // a substring test would never append it to a block that already has a narrower line.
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
// each direct child cell, which commits its own history. `commit --only`
// takes only those paths, so a path the owner staged elsewhere stays staged.
// The engine never creates a repository, never writes the owner's repo config
// (identity is passed per invocation, see gitCell), and never force-adds.

// `cell_commits` from _meta/config.json. `current` (default): commit on the
// checked-out branch. `off`: no git call at all; files stay for the owner.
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
  if (value === 'current' || value === 'off') return value;
  noteOnce('config', `[agent-tree] cell_commits in ${CONFIG_PATH} is ${JSON.stringify(value)}, not current or off: cell commits are skipped.`);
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
// Only read-only git calls run here: the index is never touched on a skip.
// Read-only, and run before ANY add or commit: the repository the cell resolves
// to is in the middle of an operation, or the cell has unmerged paths (an add
// would resolve the owner's conflict with its markers still in the file). Also
// used by the format 2 -> 3 migration: a nested repo can be mid-merge too.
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

// git add/commit on the shared index. index.lock held by the owner's own git
// is retried with the backoff the runner always used; after that the caller
// reports it and the turn goes on.
function runIndexed(address, args, label) {
  let res = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) sleepMs(attempt === 1 ? 300 : 900);
    res = repositoryDeps.gitCell(address, args);
    haltIfKillUnconfirmed(address, res, label);
    if (res.status === 0 || !/index\.lock/.test(res.stderr || '')) return res;
  }
  return res;
}

// The commit itself. Callers hold the cell mutex and the project git mutex.
function commitShared(address, message) {
  refuseIfCellGitOrphanSuspected(address);
  const reason = skipReason(address);
  if (reason) {
    noteOnce(reason.key, `[agent-tree] ${reason.message}`);
    return;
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
  const spec = cellPathspec(address);
  const add = runIndexed(address, ['add', '-A', ...spec], 'add -A');
  if (add.status !== 0) {
    console.error(`[agent-tree] commitCell("${address}"): git add -A failed (status=${add.status}): ${errText(add)}`);
    return;
  }
  // exit 0 iff nothing of THIS cell is staged: an ordinary no-change turn.
  const diff = repositoryDeps.gitCell(address, ['diff', '--cached', '--quiet', ...spec]);
  haltIfKillUnconfirmed(address, diff, 'diff --cached --quiet');
  if (diff.status === 0) return;
  if (diff.status !== 1) {
    console.error(`[agent-tree] commitCell("${address}"): git diff failed (status=${diff.status}): ${errText(diff)}`);
    return;
  }
  const res = runIndexed(address, ['commit', '--only', '-q', '-m', message, ...spec], 'commit');
  if (res.status !== 0) {
    console.error(`[agent-tree] commitCell("${address}"): git commit FAILED after retries; git says: ${errText(res)}`);
  }
}

// Birth: the cell's files join the project history with the birth commit.
// Loud, not fatal (a birth already paid for a backend call); the durable
// marker written before a throw is what blocks the next attempt.
export function initCellGit(address, { isBirth = false } = {}) {
  try {
    refuseIfCellGitOrphanSuspected(address);
    ensureCellGitignore(address);
    ensureProjectGitignore();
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
export function commitCell(address, message) {
  if (cellCommitsMode() === 'off') return;
  repositoryDeps.withCellMutex(address, 'git', () => {
    try {
      refuseIfCellGitOrphanSuspected(address);
      ensureCellGitignore(address);
      repositoryDeps.withGitMutex(() => commitShared(address, message));
    } catch (e) {
      if (!(e instanceof GitTreeKillUnconfirmedError)) throw e;
      console.error(`[agent-tree] ${e.message}`);
    }
  });
}
