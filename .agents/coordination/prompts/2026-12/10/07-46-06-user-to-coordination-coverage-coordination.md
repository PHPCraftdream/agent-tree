# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-10T07:46:06+01:00
- chain: coordination
- task slug: coverage-coordination
- brief file: tasks/2026-12-10-0617-coverage-coordination.md
- caller: owner

---

Task #45 (coordination part), round 3, small. Round 2 is committed on `bugfix/coverage-coordination`; same worktree, do not commit. Accepted: every table row, the seams, and the `.gitignore` incident handling (good that you noticed and restored it; keep every test that touches birth on a sandbox `--cwd`).

One function is left: `onAnswer` inside `runChildOf` in `skills/agent-new/assets/commands/dispatch.js` (functions 96.97 percent). It runs only in the detached child (`--run-detached`). Cover it in process: call `dispatchCommand` (or the exported function that reaches `runChildOf`) with the internal switch and the environment marker that `detach.js` expects, substituted dependencies and a fake backend registered the way `dev/test/unit/lifecycle/wake/detach.test.js` does (read that file first: it already drives the child part in process, with a real descriptor in a temp tree; reuse its helpers, do not duplicate them), so that the answer callback fires. If `runChildOf` can only be reached through `process.exit` or process-global state, add the smallest seam (a default-valued dependency, as you did for the others) and test through it.

After that, measure `commands/dispatch.js` once more with the union of every in-process test file that imports it (same command pattern as in round 2) and report the numbers. Also run the full list of YOUR new and changed test files once more together, to confirm they pass in one run: `capc 10 node --test <files>`.

Report back on task #45 (coordination, round 3): the union result for `dispatch.js`, the seam if you added one, and the combined run result. Short.

---
(Follow-up 2 on tasks/2026-12-10-0617-coverage-coordination.md — the whole task, including this round, is in that one file in your own working directory.)
