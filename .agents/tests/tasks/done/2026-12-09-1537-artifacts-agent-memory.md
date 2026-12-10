Task #52 (bugfix): the artifact check fails on main since node memory became tracked, and it must be fixed.

Your git worktree: `worktrees/artifacts-scope` on branch `bugfix/artifacts-agent-briefs` (path relative to the project root; from your cell it is `../../worktrees/artifacts-scope`). It starts from the current `main`. Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push, do not run tests, builds or npm: the parent runs everything and reports back.

Evidence: `npm run check:artifacts` on main reports `.agents/backend/tasks/2026-12-09-1224-tree-policy.md:12: npm script "names" is not defined in package.json`. Since the shared-git change (tree format 3) the cells of the agent tree (`charter.md`, `notes/`, `tasks/`) are folders of the project repository and the engine commits them, so `git ls-files` now returns them and your check reads them as documentation. The file is a task brief the router wrote to a node: prose, verbatim, never rewritten, and it quotes commands the way a person talks about them ("`npm run` names").

Wanted (acceptance):
1. Decide, rule by rule, how the checks treat the tracked agent memory under `.agents/<cell>/` (and `.agents/_meta/` if it ever gets tracked). Suggested split, change it if your reading of the code says otherwise: task briefs (`.agents/**/tasks/**`) are historical router messages, so the checks that interpret prose (npm script names, relative markdown links, line-range anchors) skip them; charters and notes are the node's living documentation, so every rule keeps applying to them; the machine-specific path rule applies to ALL tracked agent memory, briefs included, because a private path in a public repository is a leak wherever it sits. State the split in one sentence per rule in the code and on the knowledge page.
2. After your change `npm run check:artifacts` is clean on the current tree: read the tracked `.agents/**` files and check each rule against them, and fix any other real finding you meet in a charter or note (the nodes write those files; do not edit a brief).
3. Tests: fixtures for each case (a brief with prose that would trip the npm rule is skipped; the same prose in a note is a finding; a private path in a brief is a finding; a dead link in a charter is a finding).
4. Same change, no leftovers: the tests knowledge page (`dev/docs/knowledge/tests.md`, 300-line limit) and the allowlist file if you used it (prefer a rule over an allowlist entry), `dev/docs/CHANGELOG.md` line under Unreleased. Keep every file within the structure gate (500 lines per code file; `dev/scripts/` is at its entry limit, so no new files there).

Non-goals: do not change the engine; do not change which files the engine tracks.

Report back on task #52: the files you changed, the rule split in a sentence per rule, other findings you fixed, and anything you could not verify.

---

## Report (2026-12-09 16:00)

Verified by the parent: merged (774c7a2), check:artifacts clean on main.
