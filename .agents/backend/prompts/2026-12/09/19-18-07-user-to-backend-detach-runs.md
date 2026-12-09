# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-09T19:18:07+01:00
- chain: backend
- task slug: detach-runs
- brief file: tasks/2026-12-09-1818-detach-runs.md
- caller: owner

---

Task #39 (stage 7): nested calls that do not block. `--detach` for `send` and `delegate task`, and `runs wait` / `runs result`, so a delegating agent (or any harness) can start work, keep going, and collect the answer later without being killed by its own tool timeout.

Your git worktree: `worktrees/detach` on branch `feature/detach-runs` (path relative to the project root; from your cell it is `../../worktrees/detach`). It starts from the current `main` (tree format 4, caller identity and reach rules, `delegate task`, `delegate area`, prompt journal, `subtree`, policy block). Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push, do not run tests, builds or npm: the parent runs everything and reports back. First re-read your notes and `dev/docs/knowledge/backend.md`, then the call path: `lib/lifecycle/wake/`, `lib/foundation/backend-call/`, `backends/claude/` (the supervisor and worker), `lib/coordination/meta/` (`runs.jsonl`, `runStart`, `runEnd`), `views/display/` for `runs`, `commands/dispatch.js`, `lib/foundation/state/caller.js` (reach table).

Why: `delegate task` is synchronous. The delegating agent runs it from a shell tool inside its own backend call; the shell tool of the harness has its own timeout (Claude Code's is about two minutes by default), and the outer call has a total timeout (20 minutes by default). A child that works longer is cut off with the caller, leaving an orphaned call. A harness driving the tree faces the same problem.

Wanted (acceptance):
1. `send` and `delegate task` accept `--detach`. Everything that can be refused is refused in the foreground exactly as today (scope, busy target with exit 7, unknown address, budget admission, owner-only rules), BEFORE anything is started and before any brief or journal record is written for a refused request. When admitted, the engine starts the call in a detached child process (a second engine process running the same call; the internal switch for it is not documented as a user flag and is refused for an agent caller), records a run descriptor, and returns at once: text `run <id> started on <address>`; with `--json` one document `{schema: 1, run_id, address, session, status: "started"}`. The foreground part writes the brief and the prompt-journal record before it returns (the journal rule: before the backend call).
2. The run id is the one the existing run records already use (`runs.jsonl`), so `runs <address>` shows the detached call like any other. The descriptor lives under `_meta/` (service data, untracked), holds state (`started`, `done`, `failed`, `lost`), the child's pid, start and end time, the exit code and the result document (the same document the foreground call would print with `--json`), and who started it (the caller).
3. `runs wait <run-id> [--timeout <seconds>] [--json]`: waits until the run ends, default 90 seconds and at most 600 (the default stays below common tool timeouts). On completion it prints what the foreground call would have printed and exits with the same exit code. If the timeout passes with the run still going: exit 10 (new exit code, "still running; wait again") and one line with the elapsed time; it never kills anything. `runs result <run-id> [--json]`: prints the result when finished (exit as the call), exit 10 when not finished yet, exit 3 for an unknown run. Document exit 10 in the exit table of `skills/agent/SKILL.md`.
4. A run whose child died without an end record (pid gone, descriptor still `started`) is reported as `lost`, exit 4, with the text that follows the project's rule: absence of a terminal record is not proof of failure; inspect `runs <address>`, `log`, `locks list` before resubmitting. Never resubmit automatically.
5. Reach: a run descriptor belongs to the address it ran on and to the caller who started it. An agent may `wait` and read results for runs it started itself and for runs on its own descendants; the owner for any. Others are refused with the usual reach message.
6. The detached child holds the session lock as any call does (the target shows as busy); a second `--detach` to a busy target is refused in the foreground with exit 7. The child inherits the project, engine path and agent environment exactly as a foreground call would. Windows: the child must not open a console window and must outlive the parent; keep the existing tree-kill and orphan supervision of the backend call inside the child unchanged.
7. Does the on-disk format change? The descriptors are new service files under `_meta/` that an older engine never reads; decide and justify in your report (a bump is probably not needed, but check what `runs` of an older engine does with a start record that has no end).
8. The system prompt paragraph for `agent_engine=allow` (engine-built) gains one sentence on `--detach`, `runs wait` and `runs result`. With the default policy it stays byte-identical.
9. Same change, no leftovers: tests (every refusal happens in the foreground with nothing written; detach returns before the call ends; wait returns the result and the exit code; wait timeout gives exit 10 without killing; result before the end gives 10; lost run; reach for agent and owner; json shapes; the internal switch refused for an agent). Process tests that spawn real detached children must use the repository's patterns for cleanup and timing (read `dev/test/process/README.md` and your notes on process tests under a CPU cap: files run one at a time under `capc 10`, deadlines must be generous, and a test may only kill processes it started itself, by PID). The command table in `skills/agent/SKILL.md`, `COMMAND_FLAGS`, the dispatcher's unknown-command message and the frozen `dev/test/unit/entry/baseline-entry.js` need the new words (the artifact check compares them), `skills/agent/references/json-output.md`, the knowledge page `dev/docs/knowledge/backend.md` (300-line limit; shorten elsewhere; also fix lines near 181 and 204 that still say "below format 3": the wake gate now refuses trees older than the engine's format, read `refuseWakeOnOldTree`), `dev/docs/CHANGELOG.md`. Keep every file within the structure gate (500 lines per code file, 7 entries per directory; check entry counts; `birth/impl.js` is at 452). `npm run check:artifacts` must still pass; fixtures must not write real absolute paths into a tracked tree.

Non-goals: no queues or schedulers; no automatic retry; no cancel command in this task (say in the report whether a `runs cancel` is needed and what it would take); no change of timeouts of the backend call itself.

Report back on task #39: the files you changed, how the detached child is started and how it reports, the descriptor shape, the exit codes, the reach rule, your format decision, the tests you added, and anything you could not verify.

---
(Durable copy of this brief: tasks/2026-12-09-1818-detach-runs.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
