// Format 2 -> 3: a cell that still owns a nested .git becomes a plain folder of
// the project repository. Its history is moved, never deleted, to
// _meta/<address>/legacy-cell.git (outside the cell, untracked).
//
// Idempotent: a cell whose .git is already gone is skipped. A refusal leaves
// the cells before it migrated and the format at 2, so `migrate` simply runs
// again once the cause is fixed.
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join, relative as pathRelative } from 'node:path';
import { cellDir, metaDir, projectDir, die, toGlobPath } from '../state.js';
import { repositoryDeps, cellPathspec, ensureProjectGitignore, unsafeIndexState } from './repository.js';
import { haltIfKillUnconfirmed } from './orphan.js';

export const LEGACY_HISTORY_NAME = 'legacy-cell.git';
export const legacyMigrationDeps = { renameSync };

export function legacyHistoryPath(address) {
  return join(metaDir(address), LEGACY_HISTORY_NAME);
}

function errText(res) { return (res.stderr || '').trim(); }

// Commit whatever the cell's own repo holds but has not committed, excluding
// child cells (their pending changes belong to their own history), then move
// the .git aside. Every refusal happens BEFORE the move, so a refused cell keeps
// its nested repo intact.
function migrateOne(address) {
  const gitEntry = join(cellDir(address), '.git');
  if (!statSync(gitEntry).isDirectory()) {
    die(`Refused: the .git of "${address}" is a file (a linked worktree or a submodule), not the cell's own history directory. `
      + 'Move it aside by hand, then run migrate again.', 1);
  }
  const target = legacyHistoryPath(address);
  if (existsSync(target)) {
    die(`Refused: "${address}" still has its own .git, and archived history already exists at ${target}. Nothing was overwritten. `
      + 'Move one of the two aside by hand, then run migrate again.', 1);
  }
  // Before any add/commit: a nested repo that is mid-merge, or has unmerged
  // paths, is refused with its state named. Nothing is staged, committed or moved.
  const unsafe = unsafeIndexState(address);
  if (unsafe) {
    die(`Refused: the repo of "${address}" is not clean (${unsafe.message}). Nothing was committed or moved for it; `
      + 'finish or abort that inside the cell, then run migrate again.', 1);
  }
  const spec = cellPathspec(address);
  const stage = repositoryDeps.gitCell(address, ['add', '-A', ...spec]);
  haltIfKillUnconfirmed(address, stage, 'add -A (migrate)');
  if (stage.status !== 0) {
    die(`Refused: could not stage the pending changes of "${address}" in its own repo (status ${stage.status}): ${errText(stage)}. `
      + 'Nothing was moved for it; fix the cause, then run migrate again.', 1);
  }
  const pending = repositoryDeps.gitCell(address, ['diff', '--cached', '--quiet', ...spec]);
  haltIfKillUnconfirmed(address, pending, 'diff --cached --quiet (migrate)');
  if (pending.status === 1) {
    const commit = repositoryDeps.gitCell(address, ['commit', '--only', '-q', '-m', 'migrate: pending changes before the shared git', ...spec]);
    haltIfKillUnconfirmed(address, commit, 'commit (migrate)');
    if (commit.status !== 0) {
      die(`Refused: could not commit the pending changes of "${address}" in its own repo (status ${commit.status}): ${errText(commit)}. `
        + 'Nothing was moved for it; fix the cause, then run migrate again.', 1);
    }
  } else if (pending.status !== 0) {
    die(`Refused: could not check the pending changes of "${address}" (status ${pending.status}): ${errText(pending)}. Nothing was moved for it.`, 1);
  }
  mkdirSync(metaDir(address), { recursive: true });
  try {
    legacyMigrationDeps.renameSync(gitEntry, target);
  } catch (e) {
    die(`Refused: could not move the nested repo of "${address}" to ${target} (${e.message}). Nothing was deleted. `
      + 'Close whatever holds files in the cell (an editor, a git GUI, a shell inside it), then run migrate again.', 1);
  }
  return target;
}

// The project index may still list a migrated cell as a gitlink (the owner's
// `git add -A` at the project root stored the nested repo that way). The engine
// skips that cell's commits until the owner removes the entry, so say it now.
function noteProjectGitlink(address) {
  if (!existsSync(join(projectDir, '.git'))) return;
  const spec = cellPathspec(address);
  const stage = repositoryDeps.gitCell(address, ['ls-files', '-s', ...spec]);
  haltIfKillUnconfirmed(address, stage, 'ls-files -s (migrate)');
  const links = (stage.stdout || '').split('\n').filter((l) => l.startsWith('160000 '));
  if (links.length === 0) return;
  const home = toGlobPath(pathRelative(projectDir, cellDir(address)));
  console.error(`[agent-tree] migrate: the project index still records "${address}" as a nested repository (gitlink). `
    + `Run "git rm --cached -r --ignore-unmatch ${home}" in the project, then commit that removal, so the cell's files can be committed.`);
}

// Called from the format 2 -> 3 step with every known address. Holds the git
// mutex, so no engine commit runs while a .git is being moved. Cells with a
// .git that is not one of `addresses` are not touched.
export function migrateNestedCellRepos(addresses) {
  let moved = 0;
  repositoryDeps.withGitMutex(() => {
    for (const address of [...addresses].sort()) {
      if (!existsSync(join(cellDir(address), '.git'))) continue;
      migrateOne(address);
      noteProjectGitlink(address);
      moved++;
    }
  });
  // The .gitignore block gains the legacy-cell line only when something moved:
  // a tree with no nested repo leaves the owner's project file alone.
  if (moved > 0) ensureProjectGitignore();
}
