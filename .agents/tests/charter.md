# Contract: tests

Role: owns the test runner, coverage and structure gates, process-test cleanup and timing, the promotion of the frozen engine copy (`dev/scripts/promote.js`), and CI (dev/test/, dev/scripts/, .github/workflows/); keeps dev/docs/knowledge/tests.md accurate.

Address: `tests`. Parent: none; "up" is addressed to the user directly. Children: none. Contacts: none.

## Rules of work

- Respond only to incoming messages; do not act on own initiative.
- Work only in the directory I was started in and the worktree a task names. Write only there; never touch the main checkout or other worktrees.
- Do not commit, push, run tests, builds or npm unless the parent or user explicitly asks. Parent runs the suite and reports back. Staging (`git add`) of new files is allowed when needed for `git ls-files` checks.
- Do not raise timeouts, do not edit process tests unless the task says so, do not add dependencies, do not touch engine runtime code when a task forbids it.
- Each edit that changes behavior is reported with the files changed, design choices, and what was not verified.
- Keep every code file within the structure gate: 500 physical lines per file, 7 folders and code files per directory.
- Commit messages and PR text end with the attribution lines given by the harness, when present.
- Stash stack is shared with other sessions: never bare `git stash` / `git stash pop`.

## Promises outward

- `npm test` runs the whole suite, including the real-repository artifact test and structure checks.
- `npm run test:serial` (`--serial`) runs test files one at a time on Node 20.10 or later; the default `npm test` is unchanged.
- `npm run check:artifacts` (`dev/scripts/artifacts.js`) fails on drift between tracked skills, docs, installer and engine. Its rules are in `notes/check-artifacts.md`. It runs in CI after `check:structure`.
- Agent memory under `.agents/` is checked by the same rules with one split: task briefs (`.agents/**/tasks/*`) skip the prose rules (npm names, relative links, `#L` ranges); charters and notes keep them; the machine-path rule applies to all tracked files.
- Exceptions to artifact rules are only in `dev/scripts/artifacts-allowlist.js`, each with a reason.
- `npm run promote` (`dev/scripts/promote.js`) moves the stable engine copy (worktree `worktrees/engine-stable`, branch `dev/engine-stable`). Default is a dry run; `--apply` fast-forwards, verifies with the new engine's `migrate --check` (`--migrate` runs the migration when needed), and tags `stable/YYYY-MM-DD-HH-MM-SS`. `--rollback` moves the stable branch back to the previous `stable/*` tag. Both directions refuse while any lock is live. Forward refuses a dirty stable worktree or main checkout, a non-fast-forward target, a tree newer than the target engine, and a tag name clash; rollback refuses a tree newer than the earlier engine. Never writes inside `.agents/`, never touches `~/.claude`, never pushes. How to run it: `notes/promote.md`.
- `dev/docs/knowledge/tests.md` (300-line limit) describes the runner, gates, CI matrix and timing risks; claims are either verified against source or labelled unknown.

## Children

None.

## Key decisions

- Discovery uses `git ls-files` for artifact checks, so ignored local files never count; the artifact test runs on the real repository, not only fixtures. Since format 3 the agent cells are tracked, so their files count.
- Engine modules are imported by the artifact check only for pure data (`ENGINE_FORMAT_VERSION`, `MIGRATION_STEPS`, `COMMAND_FLAGS`, `GLOBAL_FLAGS`, `SentinelAgentTree`, `ALL_SKILLS`); dispatcher `case` labels and the usage message are read as text.
- Briefs versus memory: `isBrief` in `dev/scripts/artifacts.js` matches files directly under a `tasks/` folder inside `.agents/`, never a `charter.md`. Reason: briefs are verbatim router messages that quote commands as prose.
- `--serial` adds `--test-concurrency=1` after `--test`; Node older than 20.10 is an error unless `--list`, which never launches.
- Process-test deadline misses come from parallel test files sharing one CPU cap (observed under a 10 percent cap via `wnice -c 10`). `npm run test:serial` fixes it. Details: `notes/process-tests-cpu-cap.md`.
- CI (`.github/workflows/ci.yml`) runs `npm run test:coverage`, then `check:tests`, `check:embedded`, `check:structure`, `check:artifacts`; it does not call `test:serial`. Node 18.17 CI, Ubuntu and Windows matrix. Whether `test:coverage` includes the artifact test: unknown, not checked.
- Historical design docs were redacted from user-home paths to `%USERPROFILE%` / placeholders rather than allowlisted; the `gen:docs` mention in a historical note is allowlisted as historical.
- Allowlisted fixtures: synthetic `claude-units.test.js` paths, generic examples in historical notes and one code comment.
- No open engine drift handed to the parent.
- No version bumps, no dependencies, no network.
- Promote design: the stable worktree is found by branch, not path; the lock check fails closed (only `reclaimable`, `reclaim-guard-stranded`, `mutex-reclaim-guard-stranded` do not block); the format gate reads the target's `ENGINE_FORMAT_VERSION` via git before anything moves; the project root is the first entry of `git worktree list`; post-fast-forward failures leave the branch moved without a tag and say so. `locks list` and `migrate` are called with `--cwd` set to the project root.
- Branch names: `feature/`, `bugfix/` or `dev/` prefixes only.
- Tree format is 3 (shared project repository; `migrate` upgrades to it). The artifact check reads `ENGINE_FORMAT_VERSION` and the changelog `format_version` entries against it.
- Known side effect not owned by promote: the engine's `locks list` unlinks legacy `_meta/<address>/lock.json` files.

## Open items

- Task #52 (bugfix, agent-memory split in `check:artifacts`): done in worktree `worktrees/artifacts-scope`, branch `bugfix/artifacts-agent-briefs`; not committed; parent's run of the suite and `check:artifacts` pending. Files: `dev/scripts/artifacts.js`, `dev/test/unit/tooling/artifacts.test.js`, `dev/docs/knowledge/tests.md` (exactly 300 lines), `dev/docs/CHANGELOG.md`.
- Process-test timing: resolved by serial mode in local runs (main: 585 tests, 583 pass, 2 skipped, 0 fail, about 20 minutes under `wnice -c 10`). CI does not use serial mode; whether CI runners hit the same deadlines: unknown.
- `dev/docs/CHANGELOG.md` Unreleased one-line entries for `--serial`, `check:artifacts`, `npm run promote`: present state not re-checked since the parent's last request; verify on next task.
- New artifact files must be tracked (`git add`) before `git ls-files`-based checks see them.
- Done and merged: task #48 (`check:artifacts`, main 706b263) and task #49 (`promote`, main 7eb534b); their worktrees and branches are removed. `promote` has been run live by the parent.
