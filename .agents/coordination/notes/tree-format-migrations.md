# Adding a tree-format migration step

Conclusions from the code as of format 2. Paths are relative to the project root.

## Where things live

- Constant and steps: `skills/agent-new/assets/lib/coordination/format.js` — `ENGINE_FORMAT_VERSION` and `MIGRATION_STEPS`.
- Plan, runner, stamp: same file — `migrationPlan()`, `runMigrationStep()`, `stampFirstBirth()`, `checkTreeFormat()`.
- Command: `skills/agent-new/assets/lib/views/migrate.js` — `applyMigration()`, `liveNodeLocks()`, `cmdMigrate()`. Routed from `skills/agent-new/assets/commands/dispatch.js`.
- Gate: `checkTreeFormat()` is called in `dispatch()` (dispatch.js, before every command except `migrate`), not in `dispatchCommand()`.
- Artifact check: `dev/scripts/artifacts.js`, `checkTreeFormat()`. Reads `MIGRATION_STEPS`, `ENGINE_FORMAT_VERSION`, and requires `dev/docs/CHANGELOG.md` to mention `format_version`.

## Steps to add format N to N+1

1. Bump `ENGINE_FORMAT_VERSION` to N+1.
2. Append `{ from: N, to: N+1, name, run }` to `MIGRATION_STEPS`. `run(addresses)` must be idempotent: a crash mid-step leaves the old stamp, and a re-run finishes the step.
3. Do not stamp inside `run`. `runMigrationStep()` writes `format_version = to` after `run` returns, so a stamped format always means its step finished.
4. A stamp-only step (no data change) is valid. Format 1 to 2 is one: `run: () => {}`.
5. Update in the same change: the `migrate` rows in `skills/agent/SKILL.md`, `dev/docs/CHANGELOG.md` (must mention `format_version`), `dev/docs/knowledge/coordination.md`, and the `promises outward` section of `charter.md`.
6. Tests: `dev/test/unit/interface/migrate.test.js`, `dev/test/unit/entry/format-gate.test.js`, `dev/test/unit/lifecycle/birth.test.js`, `dev/test/unit/tooling/artifacts.test.js`, `dev/test/e2e/interface/migrate-cli.test.js`. Derive "newer tree" from `ENGINE_FORMAT_VERSION + 1`.

## What the artifact check verifies

- `MIGRATION_STEPS` sorted by `from` starts at 0.
- Steps are contiguous: each advances exactly one format and continues from the previous `to`.
- The highest `to` equals `ENGINE_FORMAT_VERSION`.
- The changelog mentions `format_version`.

It does not run the steps or read any tree. Not verified here: whether the check passes on the current tree (the parent runs gates).

## Consequences

- A new engine's first node stamps `ENGINE_FORMAT_VERSION` directly (`stampFirstBirth`). A new step therefore never applies to a tree created after the bump.
- The frozen engine (`worktrees/engine-stable`) refuses any tree newer than its own format. Shipping format N+1 locks it out of N+1 trees by design.
- Feature branches that add steps conflict on `MIGRATION_STEPS` and `ENGINE_FORMAT_VERSION`. Pending: `feature/shared-git` plans format 3.
