# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-10T12:00:14+01:00
- chain: backend
- task slug: runs-cancel
- brief file: tasks/2026-12-10-1100-runs-cancel.md
- caller: owner

---

Task #59 (was #54): `runs cancel` — a command that stops a detached run. Report back on this task id.

Your git worktree: `worktrees/runs-cancel` on branch `feature/runs-cancel` (from your cell: `../../worktrees/runs-cancel`). Starts from the current `main`. Do not touch the main checkout or other worktrees; do not commit; do not push. You may run `capc 10 npm run check:artifacts`, `check:structure`, `check:embedded`, and your own new or changed test files one at a time under `capc 10 node --test <file>`. Never the whole suite, never `npm test`, never `npm run promote`. Time box: this call.

Why: `send --detach` and `delegate task --detach` start a second engine process; `runs wait` and `runs result` collect it. Nothing stops it. If an agent hangs, the operator has to find a PID by hand, and a child that lost its parent keeps the node's session lock. This is the one hole in the lifecycle of a call: start, wait, result exist; stop does not.

Facts you can rely on (read `notes/detached-runs.md` and the code in `lib/lifecycle/wake/` and `lib/foundation/state/runs.js` first): the run descriptor `_meta/runs/<run-id>.json` is the only hand-off; the lost rule `effectiveRunState`; the detached child holds the session lock and the budget intent; process supervision and tree kill live in `backends/shared/`; a kill that cannot be confirmed must leave the "suspected orphan" mark (lock held and flagged, cleared only by `locks release --force`; see your charter and `lib/coordination/` rules); the owner is never restricted, an agent is limited by the reach rules (`lib/foundation/state/caller.js`).

Wanted (observable acceptance):
1. `runs cancel <run-id>` (with `--json` as one schema-1 document like the other `runs` commands). It records the request in the descriptor (`cancel_requested`, who, when) and stops the run's process tree through the existing supervisor tree-kill, then reports the outcome. It never kills by image name, only by the run's own PIDs.
2. Outcomes, each with its own exit code and message that you document in `notes/detached-runs.md`: stopped and confirmed (the run ends as failed with a cancelled marker; the session lock is released by the normal path); kill not confirmed (the node is marked suspected-orphan, nothing is released, message tells the operator what to inspect); run already finished (nothing to do, shows its final state); unknown run id (exit 3 as for `wait`); run lost (exit 4 as for `wait`, nothing killed because no live pid is proven); out of reach.
3. Rights: only the agent that started the run and the owner. An agent above a strict descendant may read (`wait`, `result`) but not cancel. Refusal exit 1 before anything is touched.
4. The cost journal rule stays as it is: an intent owned by a process that died unpaired counts as unknown cost. Do not invent a new cost state. Say in the report what a cancelled paid call books.
5. A `runs wait` or `runs result` on a cancelled run must be consistent with the new state (a clear message and a stable exit code, documented).
6. Tests: process tests with the STUB backend (`AT_STUB_SLOW_MS`), real processes, no kill by name, each test waits for its own child and removes its sandbox through the retrying helper (see `dev/test/helpers/backend-harness.js` and `notes/test-lessons.md`; the CI taught that tests must not depend on the host: platform branches through an injected `platform`, no global git identity, killed process on Linux answers signal 0 until reaped so poll up to 10 s). Unit tests for the descriptor transitions. The repository gate is 100 percent lines and functions, so every new line needs a test that runs inside the test process.
7. Docs, at the same size as the rest: `dev/docs/knowledge/backend.md` (300-line limit; shorten elsewhere if needed), `notes/detached-runs.md`, `skills/agent/SKILL.md` and `skills/agent/references/integration.md` (the command and its exit codes), `skills/agent/references/json-output.md` if the document shape is new, `dev/docs/CHANGELOG.md` (Added), your charter's open items. `npm run check:artifacts`, `check:structure`, `check:embedded` must pass.

Scope boundaries: another node (`coordination`) is changing the `--json` shape of the list commands, including the plain `runs [address]` list view, in `worktrees/json-lists`. Do not touch the list view of `runs`; you own `runs wait`, `runs result`, and the new `runs cancel`. Another node (`tests`) changes `lib/foundation/git/repository.js` (`samePath`) and test cleanup helpers in `worktrees/test-leftovers`; do not touch those. If you must touch `commands/dispatch.js`, keep the edit to the `runs` case so the merge stays small.

Report back: files changed, the exit-code table, what a cancelled paid call books, what you did not verify, the runs you made. If something needs a decision of the owner, say it as a short numbered list in plain language with context, options and your recommendation.

---
(Durable copy of this brief: tasks/2026-12-10-1100-runs-cancel.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
