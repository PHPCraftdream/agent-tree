# Prompt send: user -> tests

- kind: send
- from: user
- to: tests
- session: main
- time: 2026-12-10T10:51:19+01:00
- chain: tests
- task slug: ci-lessons
- brief file: tasks/2026-12-10-0951-ci-lessons.md
- caller: owner

---

Task #45 (closing): write down what the first CI runs of the big branch taught, in the places a future contributor will read, and check that nothing in the suite still depends on the host.

Your git worktree: `worktrees/ci-lessons` on branch `bugfix/ci-lessons` (from your cell: `../../worktrees/ci-lessons`). Starts from the current `main` (merged, CI green on 8 of 8 jobs). Do not touch the main checkout or other worktrees; do not commit; do not push. You may run `capc 10 npm run check:artifacts` and `check:structure`, and your own changed test files one at a time under `capc 10 node --test <file>`. Time box: this call.

What happened (facts, all verified): CI ran Ubuntu and Windows on Node 18.17, 20, 22 and 24 with the 100 percent lines-and-functions gate. Five rounds of fixes were needed, none in engine logic; each was a test that depended on the machine it was written on:
1. Time zone: a UTC host has `getTimezoneOffset() === 0`; `-0` versus `0` failed a strict `assert.equal` (add `+ 0`).
2. Git identity: a CI runner has no `user.name`/`user.email`; any test commit not made by the engine (which passes its own `-c user.name=...`) fails with "Author identity unknown" before hooks run.
3. Line endings: `actions/checkout` on Windows gives CRLF; the artifact check's default reader now normalizes CRLF to LF (`readTracked`).
4. Platform branches: code guarded by `process.platform === 'win32'` is uncovered on Linux and vice versa; the fix is an injected `platform` parameter (as in `backends/rush/call.js` and `backends/codex/call.js`) so every host exercises both branches. Quoting differs by platform (`"` on Windows, `'` on POSIX): assert through the injected platform.
5. Process reaping: on Linux a killed process still answers signal 0 until its parent or init reaps it; poll up to ten seconds before asserting a killed grandchild is gone.
6. Removing a sandbox that an exiting detached child still holds fails with EBUSY/EPERM on Windows; wait for the child pid and let the cleanup retry (`removeSandbox` in `dev/test/helpers/backend-harness.js`).
7. Coverage: the gate counts only code that runs inside the test process from the repository path; sandbox copies and child processes prove behavior but add nothing. A module imported once with a `?query` suffix and once plainly appears as two instances: the merged table row hides the partial one while the total counts both (`format.js` and `detach.js` each hid a gap). Import each module with one URL; thin facade re-export modules are harmless. Use `--test-reporter=lcov` to see per-instance records (`SF:` lines).
8. Local runs: under a CPU cap, run `npm run test:serial`; the full coverage gate locally is `node dev/scripts/tests.js --coverage --serial` (about 22 minutes under `wnice -c 10`).

Wanted:
1. `dev/docs/knowledge/tests.md` (300-line limit; shorten elsewhere): a compact section "Host independence" with the eight lessons, each with the file or helper that embodies it, and what to check when a test passes locally and fails on CI. Keep the claims checkable (file and symbol names).
2. `.github/CONTRIBUTING.md`: one short bullet pointing to that section and stating the three rules a test author must follow (no reliance on global git identity or time zone or line endings; platform branches through an injected platform; one URL per module).
3. Your notes: `notes/ci-host-independence.md` (conclusions, not raw material) and refresh your charter's open items (the CI is green; `runs cancel` #54 is deferred).
4. A scan: search `dev/test/` for the patterns above that could still bite on a host the CI does not have (for example `git commit` or `git init` helpers in tests that rely on a global identity, `new Date(...)` offset arithmetic, `readFileSync` of tracked text compared with `\n`, platform checks inside tests via `process.platform` that skip coverage-relevant branches) and list your findings in the report. Fix a finding only if the fix is one line and obviously right; otherwise just list it.
5. `dev/docs/CHANGELOG.md` line (Added: documentation). `npm run check:artifacts` and `check:structure` must pass.

Report back: the files you changed, the scan findings (fixed or listed), the runs you made.

---
(Durable copy of this brief: tasks/2026-12-10-0951-ci-lessons.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
