```ktav agent-tree-metadata
format: 1
id: doc-a697ec5b-fd03-46aa-a760-18cfb2f1776b
key: tree-format-migrations
owner: owner
kind: note
links: []
sources: [
    skills/agent-new/assets/lib/coordination/format.js
    skills/agent-new/assets/lib/views/cold/migrate.js
    skills/agent-new/assets/settings/migrate.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Tree-format migrations

Conclusions from the code as of format 7 (checked 2026-12-22). Paths are relative to the project root.

## Where things live

- Constant and steps: `skills/agent-new/assets/lib/coordination/format.js` — `ENGINE_FORMAT_VERSION` and `MIGRATION_STEPS`.
- Plan, runner, stamp: same file — `migrationPlan()`, `runMigrationStep()`, `stampFirstBirth()`, `checkTreeFormat()`.
- Command: `skills/agent-new/assets/lib/views/cold/migrate.js` — `applyMigration()`, `liveNodeLocks()`, `cmdMigrate()`. Routed from `skills/agent-new/assets/commands/dispatch.js`.
- Gate: `checkTreeFormat()` runs in `dispatch()` before every command except `migrate`, not in `dispatchCommand()` (the parity harness depends on that).
- Artifact check: `dev/scripts/artifacts.js`, `checkTreeFormat()`. It reads `MIGRATION_STEPS` and `ENGINE_FORMAT_VERSION`, and requires `dev/docs/CHANGELOG.md` to mention `format_version`.

## The steps so far

| From→to | What it does |
| --- | --- |
| 0→1 | Removes legacy cell `lock.json` files; stamps 1. |
| 1→2 | Accepts the tree policy block; no data rewritten (stamp only, `run: () => {}`). |
| 2→3 | Shared git: moves each cell's own `.git` to `_meta/<address>/legacy-cell.git` after committing its pending work (`lib/foundation/git/legacy.js`). Sessions, passports and the journal are not touched. Owned by the backend node's shared-git work. |
| 3→4 | Accepts pending area requests (`kind: "area"`) in passports. Stamp only. |
| 4→5 | Accepts `backend` and `backend_opts` on those requests. Stamp only. |
| 5→6 | `prompt_retention` replaces `prompt_journal`. Stamp only: an older engine would resume tracked prompt writes. |
| 6→7 | Settings move to Ktav: tracked `config.ktav`, private `_meta/local.ktav`, and a tracked `_meta/config.json` that holds only the format. Has its own record in `_meta/settings-migration/` and stamps itself (`stamp: false`). |

A tree below the engine's format refuses `new`, `send`, `up`, `relay`, `delegate`, `compact`, `session new` and `area approve` once it has a node (see the gate in `dispatch()`).

## Steps to add format N to N+1

1. Bump `ENGINE_FORMAT_VERSION` to N+1.
2. Append `{ from: N, to: N+1, name, run }` to `MIGRATION_STEPS`. `run(addresses)` must be idempotent: a crash mid-step leaves the old stamp, and a re-run finishes the step.
3. Do not stamp inside `run`. `runMigrationStep()` writes `format_version = to` after `run` returns, so a stamped format always means its step finished. A step that writes its own layout says `stamp: false` (6→7) and must write the fence last.
4. A stamp-only step (no data change) is valid.
5. In the same change: the `migrate` rows in `skills/agent/references/commands.md`, `dev/docs/CHANGELOG.md` (must mention `format_version`), `dev/docs/knowledge/coordination.md`, and the promises in `charter.md`.
6. Tests: `dev/test/unit/interface/migrate.test.js`, `dev/test/unit/entry/format-gate.test.js`, `dev/test/unit/lifecycle/birth.test.js`, `dev/test/unit/tooling/artifacts.test.js`, `dev/test/e2e/interface/migrate-cli.test.js`. Derive "newer tree" from `ENGINE_FORMAT_VERSION + 1`.

## What the artifact check verifies

- `MIGRATION_STEPS` sorted by `from` starts at 0.
- Steps are contiguous: each advances exactly one format and continues from the previous `to`.
- The highest `to` equals `ENGINE_FORMAT_VERSION`.
- The changelog mentions `format_version`.

It does not run the steps or read any tree.

## Consequences

- A new engine's first node starts the tree at the engine format directly (`stampFirstBirth`). A new step never applies to a tree created after the bump.
- The frozen engine (`worktrees/engine-stable`) refuses any tree newer than its own format.
- Undoing 5→7 is restoring a full copy, not `migrate --rollback`: see `decisions/format-7-rollback.md`.
- A format bump is not needed for a new folder that an older engine ignores, or for a config key with a default. The prompt journal (format 3 unchanged) is the example.
