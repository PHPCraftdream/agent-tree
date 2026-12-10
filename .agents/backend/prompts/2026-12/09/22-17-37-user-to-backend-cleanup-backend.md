# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-09T22:17:37+01:00
- chain: backend
- task slug: cleanup-backend
- brief file: tasks/2026-12-09-2117-cleanup-backend.md
- caller: owner

---

Task #53 (backend part): remove two inconsistencies between engine versions, so the repository keeps nothing that an older version did and the current one does differently.

Your git worktree: `worktrees/cleanup-backend` on branch `bugfix/cleanup-backend` (path relative to the project root; from your cell it is `../../worktrees/cleanup-backend`). It starts from the current `main`. Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push. You may run YOUR OWN changed test files one at a time under `capc 10 node --test <file>` (never the whole suite, never `npm test`). Time box: finish within this call.

1. The commit message of the engine's automatic cell commit reads like `turn 29 [main]: 2026-12-09 20:20` where the time is UTC, while the prompt journal (file names and headers) uses LOCAL time with the offset. Make the commit message time consistent with the journal: the same local clock, written as `YYYY-MM-DD HH:MM:SS+01:00` style (local date, time with seconds, offset) in one shared helper that the journal and the commit code both use if a suitable one exists in `lib/work/prompts/layout.js` (move or share it instead of duplicating). Existing commit messages in history stay as they are. Update the tests that check the message text, the knowledge page `dev/docs/knowledge/backend.md` (300-line limit) where the format is described, and add a `dev/docs/CHANGELOG.md` line under Unreleased (Changed).
2. Comments and user-facing text that still describe the per-cell nested repository (before tree format 3): search `skills/`, `installer/`, `README.md`, `.github/` and `dev/docs/knowledge/` for wording such as "cell's own git", "its own repo", "nested repo" and fix every place that is NOT about the legacy migration step or the legacy archive. User-facing strings first, then comments that would mislead a reader. Do not touch `dev/docs/design/` (history) and do not touch `legacy.js` semantics.

Same change, no leftovers: tests, docs and the changelog in the same diff. `npm run check:artifacts`, `check:structure` and `check:embedded` must still pass (run them: `capc 10 npm run check:artifacts` is allowed for you now). Keep every file within the structure gate.

Report back on task #53 (backend): the files you changed, each place you fixed, the runs you made and anything unverified.

---
(Durable copy of this brief: tasks/2026-12-09-2117-cleanup-backend.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
