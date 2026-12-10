# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-09T21:43:38+01:00
- chain: backend
- task slug: backend-codex
- brief file: tasks/2026-12-09-2022-backend-codex.md
- caller: owner

---

Task #44, resume. Your previous call hit the 20-minute call timeout and was killed before you could report (the engine handled it as designed: the lock is free, nothing is orphaned). Your session now has a 60-minute call timeout. The worktree `worktrees/backend-codex` holds your partial work: `skills/agent-new/assets/backends/codex.js` and `backends/codex/`, `dev/test/helpers/fake-codex.js`, `dev/test/process/codex/`, `dev/test/unit/backend/codex-units.test.js`. Re-read its state first; do not start over.

Cleanup you must do before anything else, because it is litter that must never be merged:
1. `worktrees/backend-codex/sessions.json` (a stray file at the worktree root).
2. About 37 untracked probe files under `worktrees/backend-codex/.agents/` (for example `.agents/backend/probe-models.json`, `.agents/backend/probe-prompt.err`, and everything untracked under `.agents/backend/probe/`: `LOG.txt`, `TESTLOG.txt`, `cell/`, `cmdq/`, `fakebin*/`, `p*.err`, `p*.jsonl`). Delete only untracked files there; `git status --short` shows them as `??`. Never touch tracked files under `.agents/`.
3. From now on every probe writes its output to a fresh temporary folder OUTSIDE the repository (`mktemp -d`, under the OS temp directory) and removes it when done. Probes never write inside the repository, and never into the project's `.agents/`.

Then finish the task as specified in the brief: the adapter, the evidence table, the permission model, the fake-codex tests (you may run your own files one at a time under `capc 10`), the knowledge page, README, SKILL texts, CHANGELOG, and the checklist walk. Time box: finish within this call; if something cannot be finished, stop, write what is done and what is not, and report. Keep live codex probes to the minimum that the evidence table needs; one codex process at a time; no bypass flags.

Report back on task #44: the files you changed, the mapping table with evidence, the permission model and what it enforces, the probes (count and what each proved) and their cost, the checklist, the tests you added with the runs you made, the cleanup you did, and anything you could not verify.

---
(Follow-up 1 on tasks/2026-12-09-2022-backend-codex.md — the whole task, including this round, is in that one file in your own working directory.)
