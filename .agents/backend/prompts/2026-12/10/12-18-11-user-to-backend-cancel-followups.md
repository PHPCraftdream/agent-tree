# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-10T12:18:11+01:00
- chain: backend
- task slug: cancel-followups
- brief file: tasks/2026-12-10-1118-cancel-followups.md
- caller: owner

---

Task #63: two follow-ups to `runs cancel` (your #59, merged into main as b94b63b). Report back on this task id.

Your git worktree: `worktrees/cancel-followups` on branch `feature/cancel-followups` (from your cell: `../../worktrees/cancel-followups`). Starts from the current `main`, which now also has the `--json` document shape of the list commands (the `runs [address]` list view is no longer being changed by another node) and the retrying test helpers. Do not touch the main checkout or other worktrees; do not commit; do not push. You may run `capc 10 npm run check:artifacts`, `check:structure`, `check:embedded`, and your own new or changed test files one at a time under `capc 10 node --test <file>`. Never the whole suite, never `npm test`, never `npm run promote`. The parent is running the full suite on a separate copy right now; do not start one. Time box: this call.

Decisions of the owner's agent on the four questions of your report: (1) Windows pid reuse: accept the risk as the lock layer does, no `tasklist` check; say it in `notes/detached-runs.md` if it is not there yet. (2) end record: do it, below. (3) cancel before `go`: leave the rule as it is (the run id is handed out only after `go`, so the window is tiny). (4) agent prompt: do it, below.

Wanted (observable acceptance):
1. A cancelled run ends in the per-node ledger like any other call: after `runs cancel` confirms the stop, `<address>/runs.jsonl` gets the end record with outcome `cancelled` through the existing end-of-call path (`runEnd` or the narrowest equivalent), written by the process that cancels, under the same rules as any ledger write (mutex, no cost invented). `runs <address>` then shows `cancelled`, not `UNKNOWN`, and `runs <address> --json` carries the same outcome. If the run had already ended its own record, nothing is written twice. Document the outcome in `json-output.md` where the `runs` document lists its outcomes.
2. The agent prompt: `ENGINE_CALL_PARAGRAPH` (`lib/foundation/backend-call/prompt.js`) says that waiting stops nothing but does not name `runs cancel`. Add ONE short sentence for the starter: a detached run it started can be stopped with `runs cancel <run-id>`, only by its starter, and what the answer codes mean in one clause. Keep the paragraph's length and tone; update the prompt test and any text that quotes the paragraph (`check:artifacts` will tell you). The prompt changes for every backend; say so in the CHANGELOG (Changed) and in your report.
3. Tests for both, in-process where the coverage gate needs it (100 percent lines and functions is a repository gate). The CI taught that tests must not depend on the host: no global git identity, no time zone arithmetic, no platform branches without an injected platform, killed process on Linux answers signal 0 until reaped (poll up to 10 s through the shared helper `waitUntil`), sandbox removal through `removeSandbox`.
4. Docs: `dev/docs/knowledge/backend.md` (300-line limit), `notes/detached-runs.md`, your charter's status, `dev/docs/CHANGELOG.md`. `check:artifacts`, `check:structure`, `check:embedded` must pass.

Scope: engine files of `runs cancel`, the `runs` ledger write, `backend-call/prompt.js` and their tests and docs. Nothing else. The tree format does not change (no bump); say in the report if you think otherwise.

Report back: files changed, what the ledger shows for a cancelled run before and after, the exact new sentence of the prompt, what you did not verify, the runs you made. If something needs a decision of the owner, say it as a short numbered list in plain language with context, options and your recommendation.

---
(Durable copy of this brief: tasks/2026-12-10-1118-cancel-followups.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
