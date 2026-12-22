```ktav agent-tree-metadata
format: 1
id: doc-a865191b-fcce-46fc-81d3-204000187e9f
key: shared-git
owner: owner
kind: note
links: []
sources: [
    skills/agent-new/assets/lib/foundation/git/repository.js
    skills/agent-new/assets/lib/foundation/git/legacy.js
    skills/agent-new/assets/lib/foundation/git/task-commit.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Shared git (format 3): how it works and its traps

Conclusion: a cell is a folder of the project repository. The engine runs git with the cell as cwd, adds and commits only the cell path, and never writes owner config. The project history carries node memory (charter, notes, tasks).

## Mechanics
1. No `.git` in a cell. Birth (when the project is a git repo) does not run `git init`.
2. Each engine commit: `add` limited to the cell pathspec (`.` minus child cells), then `commit --only` on that pathspec, so anything the owner staged elsewhere is not taken. Author per invocation via `-c user.name/-c user.email` = node address.
3. Lock order: cell mutex, then tree-wide `_meta/locks/_git.mutex`. Reason: two nodes share one index, so per-cell locks cannot serialize them.
4. `cell_commits`: `current` (default), `task` (the changes of a task are committed at its close, not every turn) or `off`. Invalid or unreadable counts as `off`. Owner-only to set.
5. Migration 2 -> 3 moves each nested `.git` to `_meta/<address>/legacy-cell.git`. History is kept, not deleted.

## Traps and where they are decided
- (a) index.lock held by the owner's git: retry with the runner's backoff, then soft skip; the turn is not lost.
- (b) merge/rebase/cherry-pick/revert in progress, or unmerged cell paths: skip the engine commit, one stderr note, index untouched. Lesson: the check must be read-only git and must run BEFORE any `add`. A parent run caught an `add` on an unmerged file that ran before the skip decision; the fix moved the check ahead of staging. The exact line was not recorded here; re-find it in `commitCell` / `runIndexed` if this regresses.
- (c) detached HEAD: commit allowed, one stderr note.
- (d) project not a git repo: no commit, no repo created in the owner's project, one warning per command.
- (e) owner `.gitignore` hides cell files: reported once, never force-added. In the project `.gitignore` the engine keeps only its own marked block (`ensureProjectGitignore`); the owner's lines are left alone.
- (f) node commit vs second node commit: tree-wide git mutex inside the cell mutex (see 3).
- (g) killed git child: supervision and orphan marker unchanged; the marker halts git work on that cell only, cleared by `locks clear-git-orphan`. Residual: a surviving git can still hold index.lock for other cells; they soft-skip.

## Migration failure modes
- Nested legacy repo mid-merge or with unmerged paths: refuse, nothing committed, nothing moved. The pre-move commit must not run in those states.
- Idempotent: a second run on a migrated cell does nothing.
- Rename failure (EPERM on an open file): only an injected fake test exists. Unverified on real Windows.
- Below the engine's format, waking commands refuse on a tree with a node; the message says to run migrate.

## Salvage
After a failed turn, `commitCell` still salvages the cell's pending work, now scoped to the cell path. Same trap rules apply.
