# ci-host-independence

Conclusion: the first CI runs (Ubuntu and Windows, Node 18.17, 20, 22, 24, 100% line and function gate) failed only where a test assumed its host. Five fix rounds, no engine logic changed. Eight lessons are written in `dev/docs/knowledge/tests.md` under "Host independence"; `.github/CONTRIBUTING.md` (Pull requests) states the three author rules: no reliance on global git identity, time zone or CRLF line endings; platform branches through an injected `platform`; one URL per module.

Mechanisms, one line each:
1. Time zone: `-0` differs from `0` under `Object.is`; `+ 0` normalizes. `assert.equal` coerces, so it is not the failing assertion.
2. Git identity: every test commit passes `-c user.name` and `-c user.email`; the engine passes its own.
3. Line endings: `readTracked` in `dev/scripts/artifacts.js` normalizes CRLF; multi-line anchors need normalization, single-line ones do not.
4. Platform: `inject.platform || process.platform` in backend call modules; tests pass the platform explicitly.
5. Reaping: a killed process answers signal 0 until reaped; poll in a bounded loop.
6. Sandbox removal: `removeSandbox` retries EBUSY, EPERM, ENOTEMPTY; wait for the child pid first.
7. Coverage: one module instance per URL; per-instance data appears in `SF:` records of the lcov reporter.
8. Local runs: `capc 10 npm run test:serial`; full local gate is `node dev/scripts/tests.js --coverage --serial`.

Scan of `dev/test/` (documentation task, no test or product code changed):
- Clean: git identity (no bare `commit`, `merge` or `tag` without identity), time zone (`prompt-journal.test.js` sign logic handles `-0`), host home paths (`e2e/installer/cli.test.js` sets `HOME` and `USERPROFILE` to a temp directory), multi-line anchors (normalized in `runtime.git-orphan-double-fail.test.js` and `runtime.sysdir-resolution.test.js`; `lib-git.kill-confirmation.test.js` and `cheap-token.test.js` anchors are single-line).
- F1, listed not fixed: reap waits differ from the "ten seconds" lesson. `waitForDeath` in `lib-git.kill-confirmation.test.js` and the loop in `runtime.p3-polish.test.js` poll 50 × 100 ms (5 s); `runtime.sysdir-resolution.test.js` polls 200 × 100 ms (20 s); `codex-backend.test.js` and `rush-backend.test.js` poll 100 × 100 ms (10 s). A 5 s cap may be short on a loaded runner; raising it would be a timeout change, which needs the mechanism first, and process tests are not edited without a task.
- F2, listed not fixed: `skills/agent-new/assets/lib/foundation/git/repository.js` `samePath` reads `process.platform` directly. The lowercase branch runs only on Windows; Linux CI never exercises it. Fix belongs in engine source (inject the platform), out of this task.
- F3, listed not fixed: six lifecycle unit tests (`dev/test/unit/lifecycle/birth.test.js`, `meta.test.js`, `session.test.js`, `tasks.test.js`, `wake/detach.test.js`, `wake/wake.test.js`) import engine modules with `?suffix` while the engine imports the same modules plainly. This is the item 7 hazard. Converting to plain URLs changes module state sharing; needs an lcov check per file first.
- F4, listed not fixed: direct `rmSync` of fixture roots without retry (`codex-backend.test.js` lines 39 and 252, `rush-backend.test.js` lines 42 and 249, `cheap-token.test.js` line 70, `process-cleanup.test.js` lines 32 and 171). Unknown whether a detached child can still hold them; the sandbox path already retries.

Not verified: CI results of these changes (none pushed); whether the first CI runs hit any F1 cap. The scan read grep output, not every file line by line.
