# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-10T07:26:34+01:00
- chain: backend
- task slug: coverage-backend
- brief file: tasks/2026-12-10-0617-coverage-backend.md
- caller: owner

---

Task #45 (backend part), round 2. Your round 1 is committed on `bugfix/coverage-backend` (a commit now exists; keep working in the same worktree, do not commit). Good work: the seams and the dead-code removal are accepted.

Finish what remains, with the same rules as before (real tests, no ignore pragmas, in-process tests, measure one file at a time under `capc 10`, your own test files only, time box this call):
1. `skills/agent-new/assets/lib/lifecycle/wake/detach.js` (about 110 uncovered lines): in-process tests for the starter (spawn through an injected seam, refusal, abort, handshake timeout) and for the child part (`runDetachedChild`, `awaitDispatch`, the descriptor transitions) with a fake backend registered through the registry. Put the test file where the structure gate leaves room (a new sub-folder of `dev/test/unit/` is fine if `dev/test/unit/` has fewer than 7 entries; count first; otherwise split an existing file to make room).
2. `skills/agent-new/assets/lib/foundation/git/repository.js`: the lines you listed as not covered by your own files (81-90, 116-123, 228-230, 341-343 plus anything still uncovered). Measure with ALL test files that touch it, as the CI does: `capc 10 node --test --experimental-test-coverage --test-coverage-include="skills/agent-new/assets/lib/foundation/git/repository.js" <list of every test file that imports or runs it>` (find them with a search), and report the percentages you get.
3. `skills/agent-new/assets/backends/shared/run-via-worker.js`: measure it (with the claude and rush test files together) and close any gap.
4. The race fix you made (`waitForLock`): good; no change.

Report back on task #45 (backend, round 2): the same table (file, lines, functions, with the exact command pattern you used), files added or changed, anything still below 100 percent with the reason.

---
(Follow-up 1 on tasks/2026-12-10-0617-coverage-backend.md — the whole task, including this round, is in that one file in your own working directory.)
