```ktav agent-tree-metadata
format: 1
id: doc-d29574af-5da0-4e63-b269-dfcdf824effa
key: ci-host-independence
owner: owner
kind: note
links: []
sources: []
superseded_by: null
verified: null
```
# ci-host-independence

Conclusion: the first CI runs (Ubuntu and Windows, Node 18.17, 20, 22, 24, 100% line and function gate) failed only where a test assumed its host. Five fix rounds, no engine logic changed. Eight lessons are written in `dev/docs/knowledge/tests.md` under "Host independence"; `.github/CONTRIBUTING.md` (Pull requests) states the three author rules: no reliance on global git identity, time zone or CRLF line endings; platform branches through an injected `platform`; one URL per module.

Mechanisms, one line each:
1. Time zone: `-0` differs from `0` under `Object.is`; `+ 0` normalizes. `assert.equal` coerces, so it is not the failing assertion.
2. Git identity: every test commit passes `-c user.name` and `-c user.email`; the engine passes its own.
3. Line endings: `readTracked` in `dev/scripts/artifacts.js` normalizes CRLF; multi-line anchors need normalization, single-line ones do not.
4. Platform: `inject.platform || process.platform` in backend call modules and `samePath(a, b, platform)` in `repository.js`; tests pass the platform explicitly.
5. Reaping: a killed grandchild answers signal 0 until reaped (init reaps late on a loaded host). Wait with `waitUntil` (10 s cap); pid files with `readPidFile`.
6. Sandbox removal: `removeSandbox` (exported from `dev/test/helpers/backend-harness.js`) retries EBUSY, EPERM, ENOTEMPTY for 30 s; wait for the child pid first.
7. Coverage: one module instance per URL; per-instance data appears in `SF:` records of the lcov reporter.
8. Local runs: `capc 10 npm run test:serial`; full local gate is `node dev/scripts/tests.js --coverage --serial`.

Leftovers, closed in task #61:
- Reap and pid waits under 10 s: `lib-git.kill-confirmation.test.js` (`waitForDeath`, `waitForPidfile`), `runtime.p3-polish.test.js` (pid file and reap loops), `runtime.sysdir-resolution.test.js` (pid file, reap at 20 s), `codex-backend.test.js`, `rush-backend.test.js`, `runtime.pin-lock.test.js` (both reap loops) now use the shared helpers in `process-cleanup.js`.
- Direct removal of process-test directories: now `removeSandbox`, at `process/accounting/process-cleanup.test.js` (both cleanups), `accounting/settle-dedupe.test.js`, `misc/cheap-token.test.js`, `misc/rush-backend.test.js` (two), `codex-backend.test.js` (two), and `runtime.sysdir-resolution.test.js` (replaces its local retry helper).
- `samePath` takes `platform` (default `process.platform`); unit test in `unit/core/git/repository-commit-paths.test.js` runs both branches on any host.

Open, listed not fixed:
- A. Direct `rmSync` left on purpose: files (`p3-polish` pid file, `wake-session-lock` and `postcall` mutex files) and in-process temp roots in `lib-git.kill-confirmation.test.js` (no child exists); `compact-salvage-throw.test.js` removes a dialog directory after a synchronous `runEngine` (no child alive). Unit and e2e files: 85 `rmSync` calls; their children are synchronous `spawnSync` calls, not verified case by case.
- B. Host-specific expectations, by design: `process-cleanup.test.js` (`process.platform === 'win32' ? [] : ['SIGKILL']`), `runtime.pin-lock.test.js` (`/proc` branch on Linux), `core/process/locks.test.js` (`'dead'` on Linux, `'unknown'` elsewhere), the Windows fake shims in `claude-orphan-verdict.test.js`, `claude-timeout-kill.test.js`, `helpers/fake-codex.js`, `helpers/fake-rush.js`. Each host runs its own branch; the other branch runs only on its own host.
- C. Short `waitFor` caps of 5 s in `cost-1`, `cost-2`, `liveness-cost`, `settle-failure`, `runtime.locks`; not changed. In `cost-1` and `runtime.locks` they wait for ESRCH of a direct child, which Node's child-process handling reaps, so the Linux late-reap case does not apply. In `cost-2` and `settle-failure` they wait for a backend call to start (`startCalls`), which a loaded host can delay; `cost-2` already uses 20 s for the first send.
- D. Six lifecycle unit tests (`unit/lifecycle/birth`, `meta`, `session`, `tasks`, `wake/detach`, `wake/wake`) import engine modules with `?suffix` while the engine imports the same modules plainly: the mechanism 7 hazard. Changing them changes module-state sharing; needs an lcov check per file first.

Not verified: CI results of these changes (not pushed); the sandboxed process-test runs were local, under `capc 10`, one file at a time (see the task report for the list).
