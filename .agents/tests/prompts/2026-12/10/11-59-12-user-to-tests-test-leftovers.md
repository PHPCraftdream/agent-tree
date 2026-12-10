# Prompt send: user -> tests

- kind: send
- from: user
- to: tests
- session: main
- time: 2026-12-10T11:59:12+01:00
- chain: tests
- task slug: test-leftovers
- brief file: tasks/2026-12-10-1059-test-leftovers.md
- caller: owner

---

Task #61: close the three host-dependence leftovers your own scan listed. Report back on this task id.

Your git worktree: `worktrees/test-leftovers` on branch `bugfix/test-leftovers` (from your cell: `../../worktrees/test-leftovers`). Starts from the current `main`. Do not touch the main checkout or other worktrees; do not commit; do not push. You may run `capc 10 npm run check:artifacts`, `check:structure`, `check:embedded`, and each changed test file one at a time under `capc 10 node --test <file>`. Never the whole suite, never `npm test`, never a real `npm run promote`. Time box: this call.

Why: the CI is green on 8 of 8 jobs after five rounds of fixes, and your note `notes/ci-host-independence.md` lists three spots that can still fail on a host or a moment the CI has not shown yet. Each is the same mechanism we already fixed once. The rule of the owner: a flaky or fragile test is fixed now, not queued.

Wanted (observable acceptance):
1. Direct `rmSync` without retry in process tests: every sandbox or temp removal that can race an exiting child goes through the retrying helper (`removeSandbox` in `dev/test/helpers/backend-harness.js`, or one shared helper if there are several variants; keep one implementation). On Windows an EBUSY/EPERM must be retried for up to 30 s as the helper already does. List every call site you changed.
2. The three reap or pid waits shorter than 10 seconds: poll up to 10 s (one shared helper, not three copies), so a slow Linux runner that reaps a killed process late cannot fail the assertion. Keep the poll short so a fast host is not slower.
3. `samePath` in `skills/agent-new/assets/lib/foundation/git/repository.js` reads `process.platform` directly. This is the ONE engine file you may edit in this task: add an injected `platform` parameter (default `process.platform`, as in `backends/rush/call.js` and `backends/codex/call.js`) with no behavior change, and a unit test that exercises both platform branches on any host. The `backend` node owns that layer and works in another worktree on something unrelated; keep your edit minimal so the merge is trivial.
4. Re-scan `dev/test/` once more for the same three patterns (any other direct removal, any other short wait for a process to disappear, any other `process.platform` read inside a test or a helper that decides what is asserted) and fix what is one obvious step; list the rest.
5. Update `dev/docs/knowledge/tests.md` (300-line limit; shorten elsewhere if needed) and your notes with what changed, your charter's open items, and `dev/docs/CHANGELOG.md` only if a user-visible line is needed (probably none). `npm run check:artifacts`, `check:structure`, `check:embedded` must pass. Coverage is gated at 100 percent lines and functions: the new `platform` parameter must be covered by a test that runs inside the test process.

Scope boundaries: other nodes work at the same time in `worktrees/runs-cancel` (`backend`: `runs cancel`, new process tests for it) and `worktrees/json-lists` (`coordination`: `--json` shape of list commands, many tests updated). Edit the shared test helpers compatibly (same exports, same signatures) so their branches merge cleanly; do not rewrite tests that belong to those tasks.

Report back: files changed (with each call site), what the shared helpers look like now, what you did not verify, the runs you made. If something needs a decision of the owner, say it as a short numbered list in plain language with context, options and your recommendation.

---
(Durable copy of this brief: tasks/2026-12-10-1059-test-leftovers.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
