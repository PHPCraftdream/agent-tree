import { existsSync, readFileSync } from 'node:fs';
import { join, relative as pathRelative } from 'node:path';
import { projectDir, AGENTS_ROOT, cellDir, toGlobPath, writeJsonAtomic, sleepMs } from '../state.js';
import { withCellMutex } from '../../coordination/locks-core.js';
import { gitCell } from './runner.js';
import { refuseIfCellGitOrphanSuspected, haltIfKillUnconfirmed, GitTreeKillUnconfirmedError } from './orphan.js';

export const repositoryDeps = { gitCell, withCellMutex, projectDir };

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

export function ensureProjectGitignore() {
  const path = join(repositoryDeps.projectDir, '.gitignore');
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const relSegments = pathRelative(repositoryDeps.projectDir, AGENTS_ROOT);
  const relAgentsRoot = relSegments && !relSegments.startsWith('..') ? toGlobPath(relSegments) : '.agents';
  const requiredLines = [
    `${relAgentsRoot}/**/.git/`,
    `${relAgentsRoot}/_meta/**/locks/`,
    // writeJsonAtomic's tmp-<pid> sibling (passport.json.tmp-1234,
    // config.json.tmp-1234) outlives a hard kill between the write and the
    // rename. _meta/ (unlike a cell's own tasks/) is tracked by the
    // PROJECT's own git, not a nested cell repo, so this pattern belongs
    // here too.
    `${relAgentsRoot}/**/*.tmp-*`,
    // Round 18: cellGitOrphanSuspectedPath()'s local process-safety marker
    // (a possibly-still-alive git tree-kill flag) — _meta/ is tracked by the
    // PROJECT's own git, so without this it could get committed and then
    // permanently block that cell in every OTHER checkout, where the
    // original orphaned process never existed.
    `${relAgentsRoot}/_meta/**/.git-suspected-orphan`,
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
  const missing = requiredLines.filter((line) => !existing.includes(line));
  if (missing.length === 0) return;
  writeJsonAtomic(path, existing.replace(/\n*$/, '\n') + missing.join('\n') + '\n');
}

// The same list seeds the CELL's own .gitignore: a cell is its own repo, so
// a tool run from inside it would otherwise commit its runtime state into
// the cell's history too. Never overwrites an existing .gitignore — a
// human or a backend may have written a more specific one.
//
// Git identity is the ADDRESS, not a shared "agent-tree" name: `git log`
// inside a cell is already scoped to that agent, but commits travel
// between cells (up/fork/rebirth), and the identity should travel with the
// content.
//
// isBirth is an explicit signal, not inferred from disk: cmdNew writes the
// starter charter.md BEFORE calling this, so existsSync(charterPath())
// would be true every time and report every real birth as an "adopt".
// Loud, not fatal, same posture as commitCell's own retry loop: a birth
// already paid for a backend call, and failing the whole command over a
// git hiccup would discard that. But a silently swallowed `git
// init`/`config` failure used to surface much later as an unexplained
// "commit FAILED after retries" somewhere else entirely — name the actual
// failing step here.
export function gitCellChecked(address, cmdArgs, label) {
  refuseIfCellGitOrphanSuspected(address);
  const res = repositoryDeps.gitCell(address, cmdArgs);
  haltIfKillUnconfirmed(address, res, `${cmdArgs[0]} (${label})`);
  if (res.status !== 0) {
    console.error(`[agent-tree] git ${cmdArgs[0]} failed while ${label} for "${address}" (status=${res.status}): ${(res.stderr || '').trim()}`);
  }
  return res;
}

// Bug 2: an unconfirmed tree-kill on any step below (gitCellChecked throws
// GitTreeKillUnconfirmedError) must stop the REST of this sequence
// immediately — no config/add/commit after an unconfirmed init, no commit
// after an unconfirmed add. The throw unwinds the function for that; the
// catch below is what keeps this a LOUD-but-not-fatal degradation for the
// caller, same posture the file already documents for every other git
// failure ("Loud, not fatal... failing the whole command over a git hiccup
// would discard [a birth that already paid for a backend call]") — the
// durable git-suspected-orphan marker (already written before the throw)
// is what actually blocks the NEXT attempt, not an escaping exception here.
export function initCellGit(address, { isBirth = false } = {}) {
  try {
    refuseIfCellGitOrphanSuspected(address);
    const ignore = join(cellDir(address), '.gitignore');
    // Migrate an existing cell's .gitignore (written by an older engine
    // build, before *.tmp-* existed) even when .git is already there — this
    // used to live only inside the "no .git yet" branch below, so a
    // pre-existing cell never picked it up.
    if (existsSync(ignore)) {
      const existingIgnore = readFileSync(ignore, 'utf8');
      if (!existingIgnore.includes('*.tmp-*')) {
        writeJsonAtomic(ignore, existingIgnore.replace(/\n*$/, '\n') + '*.tmp-*\n');
      }
    }
    if (existsSync(join(cellDir(address), '.git'))) return;
    ensureProjectGitignore();
    gitCellChecked(address, ['init', '-q'], 'initializing the cell repo');
    gitCellChecked(address, ['config', 'user.name', address], 'setting git identity');
    gitCellChecked(address, ['config', 'user.email', `${address.replace(/\//g, '.')}@agent-tree.local`], 'setting git identity');
    // *.tmp-*: writeJsonAtomic's tmp-<pid> sibling for tasks/*.md
    // (writeTaskBrief, follow-ups, task done) outlives a hard kill between
    // the write and the rename — without this, commitCell's `git add -A`
    // sweeps that partial file into the cell's own permanent history.
    if (!existsSync(ignore)) writeJsonAtomic(ignore, [...KNOWN_TRANSIENT_TOOL_DIRS, '*.tmp-*'].join('\n') + '\n');
    gitCellChecked(address, ['add', '-A'], 'staging the initial commit');
    gitCellChecked(address, ['commit', '-q', '-m', isBirth ? 'birth: initial charter' : 'adopt: existing cell state'], 'creating the initial commit');
  } catch (e) {
    if (!(e instanceof GitTreeKillUnconfirmedError)) throw e;
    console.error(`[agent-tree] ${e.message}`);
  }
}

// Serialized per cell by withCellMutex: two turns of one address race on a
// single index (observed: "git commit FAILED after retries" from two of
// three parallel dispatches), and worse, each `add -A` stages whatever the
// other turn has half-written. The retry loop stays as the second line of
// defence against an index.lock held from outside. A still-failing commit
// is reported loudly but is NOT fatal — the turn's answer must still reach
// its caller.
export function commitCell(address, message) {
  repositoryDeps.withCellMutex(address, 'git', () => {
    // See initCellGit's identical catch above for why this is a throw
    // (immediate stop of the REST of this pipeline — no diff/commit after
    // an unconfirmed add) that is nonetheless swallowed into a loud log
    // here rather than escaping commitCell: the durable marker written
    // before the throw is what blocks the next attempt, and a still-failing
    // commit has always been reported without dying — the turn's answer
    // must still reach its caller.
    try {
      refuseIfCellGitOrphanSuspected(address);
      initCellGit(address); // already catches this same error class internally
      // initCellGit may have just discovered (and swallowed) an unconfirmed
      // kill on one of ITS OWN steps (init/config/add/commit for a fresh or
      // re-adopted cell) — re-check before touching the index again, or this
      // sequence would run right next to the same possibly-still-alive
      // process initCellGit just flagged.
      refuseIfCellGitOrphanSuspected(address);
      const addRes = repositoryDeps.gitCell(address, ['add', '-A']);
      haltIfKillUnconfirmed(address, addRes, 'add -A');
      if (addRes.status !== 0) {
        console.error(`[agent-tree] commitCell("${address}"): git add -A failed (status=${addRes.status}): ${(addRes.stderr || '').trim()}`);
      }
      // Ordinary nothing-to-commit case detected WITHOUT running a doomed
      // commit: `diff --cached --quiet` exits 0 iff nothing is staged.
      const diffRes = repositoryDeps.gitCell(address, ['diff', '--cached', '--quiet']);
      haltIfKillUnconfirmed(address, diffRes, 'diff --cached --quiet');
      if (diffRes.status === 0) return;
      let res = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) sleepMs(attempt === 1 ? 300 : 900);
        res = repositoryDeps.gitCell(address, ['commit', '-q', '-m', message]);
        haltIfKillUnconfirmed(address, res, 'commit');
        if (res.status === 0) return;
      }
      console.error(`[agent-tree] commitCell("${address}"): git commit FAILED after retries; git says: ${(res.stderr || '').trim()}`);
    } catch (e) {
      if (!(e instanceof GitTreeKillUnconfirmedError)) throw e;
      console.error(`[agent-tree] ${e.message}`);
    }
  });
}
