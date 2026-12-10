# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-09T18:07:21+01:00
- chain: coordination
- task slug: delegate-task
- brief file: tasks/2026-12-09-1652-delegate-task.md
- caller: owner

---

Task #33, follow-up. The parent staged your work and ran `check:artifacts` and `check:structure` (clean) and the unit suite serially: 553 tests, 4 pass less than all, 2 fail. Same worktree, same rules (no commit, no push, no running anything).

Failing:
1. "parity: dies on unknown command": the frozen `dev/test/unit/entry/baseline-entry.js` carries the old `Commands: ...` text; add `delegate` in the same position as in the dispatcher message (the same one-word fix as for `migrate` and `subtree`).
2. "dispatch: an agent running an owner-only command runs nothing; request-limit and the owner go through" (in `dev/test/unit/entry/`, written for #38a): your change to the caller rules or to what `dispatchCommand` receives broke its expectations. Read the test and the failure path, decide whether the test's fixture or the behavior is outdated, keep what it proves.

Your open points, decided by the parent:
3. Reads: yes, close them. For an agent caller, `status`, `log`, `runs` and `cost <address>` are limited to the caller itself and its descendants (same rule and message as `subtree`); `tree` without an address shows the caller's own subtree, and with an address it follows the same rule; `cost` without an address for an agent is its own subtree total. `locks list` and `contacts list` likewise (own subtree). The owner is never restricted. Update the table in the report and in `skills/agent/SKILL.md`.
4. `contacts add|remove` become owner-only (the code comment already says router-only): add them to the owner-only list in `caller.js`.
5. `up` and `request-limit` for an agent: the address must be the caller itself (an agent forwards ITS OWN message to ITS parent and asks for ITS OWN limits); any other address is refused like other scope violations. The owner is unrestricted.
6. `task done` on itself stays refused for an agent (the delegator verifies and closes), as you left it. Say so in `skills/agent/SKILL.md`.
7. Budget: your note that a nested call may be refused because the outer call's reserve is visible is correct accounting, not a bug; add one sentence on it to the knowledge page and one test for the refusal path if a test can build the budget scenario cheaply (otherwise say it is untested).

Also: since delegation is the main new feature, make sure `delegate task` writes the prompt record BEFORE the call (the journal rule) and that a refused delegation (scope, busy, unknown address) leaves NO brief and NO record.

Report back on task #33: one paragraph with what you changed and anything unverified.

---
(Follow-up 1 on tasks/2026-12-09-1652-delegate-task.md — the whole task, including this round, is in that one file in your own working directory.)
