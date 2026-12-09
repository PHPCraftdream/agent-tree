# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-09T19:35:14+01:00
- chain: backend
- task slug: detach-runs
- brief file: tasks/2026-12-09-1818-detach-runs.md
- caller: owner

---

Task #39, follow-up. The parent staged your work and ran `check:artifacts`, `check:structure` and `check:embedded` (all clean) and the unit suite serially: 568 tests, 2 fail. Both are expectations that your change made outdated. Same worktree, same rules (no commit, no push, no running anything).

1. "delegate flags: task, task-var, session and json only; unknown subcommands are named" (`dev/test/unit/entry/delegate.test.js`): `delegate task` now also takes `--detach`; update the expected flag list and keep the unknown-subcommand part.
2. "the system prompt gains the engine paragraph only under agent_engine=allow, and nothing else changes" (same file or `unit/backend/agent-env.test.js`; find it by the title): the paragraph under `allow` gained your `--detach`/`runs wait`/`runs result` sentence. Update the expected text to the real paragraph (build it from the prompt module's own pieces where the test lets you, so the next sentence added cannot break it again), keep the "default policy is byte-identical" half exactly as it is.

Your point 8c is accepted (the baseline is not touched because `wait` and `result` are subcommands). Your point 11 (`runs cancel`) is accepted as a later task; the parent will add it to the list.

Report back on task #39: one short sentence.

---
(Follow-up 1 on tasks/2026-12-09-1818-detach-runs.md — the whole task, including this round, is in that one file in your own working directory.)
