# Prompt send: user -> tests

- kind: send
- from: user
- to: tests
- session: main
- time: 2026-12-09T22:17:39+01:00
- chain: tests
- task slug: cleanup-tests
- brief file: tasks/2026-12-09-2117-cleanup-tests.md
- caller: owner

---

Task #53 (tests part): make `promote` refuse a candidate that fails the artifact check.

Your git worktree: `worktrees/cleanup-tests` on branch `bugfix/cleanup-tests` (path relative to the project root; from your cell it is `../../worktrees/cleanup-tests`). It starts from the current `main`. Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push. You may run YOUR OWN changed test files one at a time under `capc 10 node --test <file>` and the three checks `capc 10 npm run check:artifacts`, `check:structure`, `check:embedded` (never the whole suite, never `npm test`). Time box: finish within this call.

Why: twice in one day `main` went red on `check:artifacts` after nodes started to track their files (first a prose rule on briefs, then the `tasks/done/` folder), and nothing stopped a promotion of such a commit. A promotion must verify the candidate it moves to.

Wanted:
1. `npm run promote` (dry run and `--apply`) runs the artifact check against the TARGET commit before it moves anything and refuses with the findings if there are any. The check works on `git ls-files` of the working tree, so decide how to evaluate a target that is not checked out: the usual case is the target equals `main` and the main checkout is clean (the script already requires that), so running the check in the main checkout is exact; when `--to <commit>` names another commit, refuse unless it equals HEAD of the main checkout, or evaluate it in a temporary detached worktree outside the repository (your choice; say why). The check uses the code of the candidate (not the stable copy's). The refusal message prints at most the first ten findings and the count. Order it with the other checks so a refusal moves nothing and writes no tag.
2. `--rollback` does not run the artifact check (a rollback must stay possible when the tree is red); say that in the code comment and in the docs.
3. Unit tests with the fake runner for: findings refuse (dry and apply), no findings proceeds, the `--to` rule you chose, the rollback exemption, and that nothing is tagged on refusal.
4. Same change, no leftovers: the `promote` section in `.github/CONTRIBUTING.md` and `dev/docs/knowledge/tests.md` (300-line limit), your notes (`notes/promote.md` after the merge: the parent will tell you), the changelog. `dev/scripts/` is at its entry limit: no new files there.

Report back on task #53 (tests): the files you changed, your rule for `--to`, the runs you made and anything unverified.

---
(Durable copy of this brief: tasks/2026-12-09-2117-cleanup-tests.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
