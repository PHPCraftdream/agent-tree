Task #49: a script that promotes the frozen engine copy, so the agent tree always runs from a verified version and never from live edits.

Your git worktree: `worktrees/promote` on branch `feature/promote-script` (path relative to the project root; from your cell it is `../../worktrees/promote`). It starts from the current `main`. Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push, do not run tests, builds or npm: the parent runs everything and reports back.

Background: the project's own agent tree runs through a frozen copy of the engine: the git worktree `worktrees/engine-stable` (branch `dev/engine-stable`), used as `node worktrees/engine-stable/skills/agent-new/assets/agent-tree.js <command> --cwd <project>`. The tree's data lives in the project's `.agents/`, never in that worktree. The system-wide skill installation under the user's home must never be touched. Until now the parent promoted by hand: check that no lock is live (`locks list`), fast-forward the stable branch to `main`, run `migrate --check`, then `migrate`.

Wanted (acceptance):
1. `npm run promote` (entry in `dev/scripts/`, logic as importable functions with an injected command runner so it is unit-testable without real git or a real tree). Default is a dry run that prints what it would do. `--apply` does it. Steps, each refusing with a clear message and a nonzero exit when it fails: (a) the stable worktree exists, is on `dev/engine-stable` and is clean; (b) the target (default: `main`; `--to <commit>` allowed) has no uncommitted tracked changes in the main checkout and is a descendant of the stable branch (fast-forward only); (c) the live tree has no live locks, asked from the CURRENTLY stable engine (`locks list --json`; read the engine's locks display code to see exactly what the JSON says and what counts as live); (d) fast-forward the stable worktree to the target; (e) run the NEW engine's `migrate --check`; with `--migrate` also run `migrate` when it reports a migration is needed (exit 1 and the "migration needed" text; but a tree NEWER than the engine is a refusal, not a migration); (f) record the promotion as a local git tag `stable/YYYY-MM-DD-HH-MM-SS` on the promoted commit (local time, every separator a dash).
2. `--rollback` moves the stable branch back to the previous `stable/*` tag. It refuses when the tree format on disk (`format_version` in `.agents/_meta/config.json`, missing means 0) is newer than the format the rollback target's engine understands (read `ENGINE_FORMAT_VERSION` from that commit's `lib/coordination/format.js`; a commit older than the format module understands format 0), because an older engine must not touch a newer tree.
3. Never writes inside `.agents/`, never touches `~/.claude`, never pushes. Prints no machine-specific absolute paths (use paths relative to the project root).
4. Unit tests with a fake runner covering every refusal and the happy path, following the repository's conventions under `dev/test/`. Keep every file within the structure gate limits (`dev/scripts/` already holds six entries and the limit per directory is seven counting folders and code files; read `dev/scripts/structure.js`, do not run it; a subfolder is one entry).
5. Same change, no leftovers: `promote` rows in `.github/CONTRIBUTING.md` (a short section on working from the stable copy, branch prefixes `feature/`, `bugfix/`, `dev/`), the tests knowledge page (`dev/docs/knowledge/tests.md`, 300-line limit), a `dev/docs/CHANGELOG.md` line under Unreleased. `npm run check:artifacts` must still pass after your change (it checks `npm run` names in docs against `package.json`, links, private paths, and more: read `dev/scripts/artifacts.js`).

Non-goals: no new dependencies; no engine runtime code; no scheduling or automation.

Report back on task #49: the files you changed, how each refusal is detected, how the JSON of `locks list --json` is read, and anything you could not verify.

---

## Follow-up 1 (2026-12-09 12:21) — parent ran check:artifacts and check:structure (both clean); one decision answered

Task #49, follow-up. The parent staged and ran `npm run check:artifacts` and `npm run check:structure`: both clean. Same worktree, same rules (no commit, no push, no running anything).

Answers to your five decisions: 1, 2, 4 and 5 are accepted as written. For 3: yes, `--rollback` must refuse while any lock is live, with the same check as the forward path (ask the CURRENTLY stable engine, same fail-closed status rule), before it moves anything. Add the refusal to the code, a unit test for it, and the one clause to the tests page and CONTRIBUTING section where rollback is described. Keep `dev/docs/knowledge/tests.md` at 300 lines or fewer.

Report back on task #49: one paragraph with the diff and anything unverified.

---

## Report (2026-12-09 16:00)

Verified by the parent: merged (7eb534b), used live to promote and migrate.
