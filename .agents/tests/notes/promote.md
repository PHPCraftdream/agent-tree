```ktav agent-tree-metadata
format: 1
id: doc-bf2ab5bc-0784-4a40-8453-c064a0059223
key: promote
owner: owner
kind: note
links: []
sources: [
    dev/scripts/promote.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# promote: moving the frozen engine copy forward and back

Conclusion: `npm run promote` (`dev/scripts/promote.js`) moves the frozen engine copy forward or back. It never pushes, never writes inside `.agents/`, never touches `~/.claude`.

Setup: stable worktree `worktrees/engine-stable`, branch `dev/engine-stable`. The worktree is found by branch, not by path. Tags: `stable/YYYY-MM-DD-HH-MM-SS`.

Flags:
- none: dry run; prints the steps, changes nothing.
- `--apply`: fast-forward stable to the target, verify with the new engine, tag.
- `--to <commit|branch|tag>`: target for forward promotion; default `main`.
- `--migrate` (forward only): allow the migration when the tree format is older than the target engine's.
- `--rollback`: move the stable branch back to the newest `stable/*` tag behind it. Takes no `--to` and no `--migrate`.

Forward order (dry run stops after step 5):
1. Find the stable worktree by branch; it must be clean.
2. Refuse if stable already sits at the target, or the main checkout has tracked changes, or the target is not a fast-forward of stable, or the tag name is taken.
3. Lock check: `locks list --json --cwd <root>` asked from the current stable engine. Any live lock refuses; `reclaimable`, `reclaim-guard-stranded`, `mutex-reclaim-guard-stranded` do not block.
4. Format gate, read via git before anything moves: tree `format_version` (`.agents/_meta/config.json`, missing means 0) vs the target's `ENGINE_FORMAT_VERSION`. Tree newer than engine refuses. Tree older refuses unless `--migrate`.
5. Artifact check of the target, run from the main checkout; the target must be its HEAD. Findings refuse before anything moves.
6. `--apply` only: fast-forward `dev/engine-stable` (`merge --ff-only`).
7. New engine: `migrate --check --cwd <root>`; with `--migrate` and a pending migration, runs `migrate --cwd <root>` and checks again.
8. Tag `stable/<timestamp>` on the target.

Failure rule: if step 6 succeeded and a later step fails, the branch stays moved, no tag is made, and the message says so. Recover by hand or with `--rollback`.

Rollback order: live-lock check first (same rule, from the current stable engine), then the tag search, then the format gate against the earlier engine (tree newer than that engine refuses). No artifact check: a rollback must stay possible while the tree is red.

Known side effect outside promote's control: the engine's `locks list` unlinks legacy `_meta/<address>/lock.json` files.
Cell history now lives in the project repository (format 3).
