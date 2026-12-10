# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-10T12:00:23+01:00
- chain: coordination
- task slug: json-lists
- brief file: tasks/2026-12-10-1100-json-lists.md
- caller: owner

---

Task #60: one machine-readable shape for the list commands. Report back on this task id.

Your git worktree: `worktrees/json-lists` on branch `feature/json-lists` (from your cell: `../../worktrees/json-lists`). Starts from the current `main`. Do not touch the main checkout or other worktrees; do not commit; do not push. You may run `capc 10 npm run check:artifacts`, `check:structure`, `check:embedded`, and your own new or changed test files one at a time under `capc 10 node --test <file>`. Never the whole suite, never `npm test`, never `npm run promote`. Time box: this call.

Why: the integration guide (`skills/agent/references/integration.md`) promises every `--json` output is one schema-1 document. It is true for `tree`, `subtree`, `status`, `log`, `cost`, `send`, `up`, `relay`, `delegate`, `area list`. It is false for `locks list`, `contacts list`, `task list`, `session list`, `runs [address]` and `cost unresolved`: they print a bare array with no `schema`. A foreign harness (rush, Codex, a script) cannot tell a document from a list and cannot detect a shape change. The tool is not released, so there is no compatibility window to keep: change the shape.

Wanted (observable acceptance):
1. Each of the six commands, with `--json`, prints one schema-1 document on stdout, built with the helpers in `lib/views/json.js`, following the conventions already used by the other documents (read `skills/agent/references/json-output.md` first; keep the naming style: one plural key holding the array, plus whatever scope fields the command already knows, such as the address). Empty results are a document with an empty array, never an empty stdout. `--json` still changes stdout only: exit codes, stderr and side effects are unchanged.
2. `locks list --json` and `cost unresolved --json` are read by the stable-engine promotion script (`dev/scripts/promote.js`) as arrays. Do NOT edit `dev/scripts/promote.js`: the parent will adapt it right after your report. In your report, state exactly which keys it must read now.
3. Update `skills/agent/references/json-output.md` (every command and shape in one place), `skills/agent/references/integration.md` where it says what is machine-readable, and `skills/agent/SKILL.md` if it mentions these outputs. `dev/docs/knowledge/coordination.md` (300-line limit; shorten elsewhere if needed), your charter's promise line for machine-readable output, `dev/docs/CHANGELOG.md` (Changed: the shape of `--json` for these commands).
4. Tests: update every test that parses the old arrays, and add one test per command for the new document including the empty case and the reach rule for an agent caller where one applies. 100 percent lines and functions is a repository gate, so every new line needs a test that runs inside the test process. The CI taught that tests must not depend on the host: no global git identity, no time zone arithmetic, no platform branches without an injected platform, LF line endings in expectations. `npm run check:artifacts`, `check:structure`, `check:embedded` must pass.

Scope boundaries: another node (`backend`) is adding `runs cancel` and touching `runs wait` and `runs result` in `worktrees/runs-cancel`. You own only the plain `runs [address]` list view (`cmdRuns` and its JSON). If you must touch `commands/dispatch.js`, keep the edit minimal so the merge stays small. Another node (`tests`) edits test cleanup helpers and `lib/foundation/git/repository.js` in `worktrees/test-leftovers`; do not touch those.

Report back: files changed, the final shape of each of the six documents (one example each), the keys `promote.js` must read, what you did not verify, the runs you made. If something needs a decision of the owner, say it as a short numbered list in plain language with context, options and your recommendation.

---
(Durable copy of this brief: tasks/2026-12-10-1100-json-lists.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
