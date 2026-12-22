```ktav agent-tree-metadata
format: 1
id: doc-d29574af-5da0-4e63-b269-dfcdf824effa
key: ci-host-independence
owner: owner
kind: note
links: []
sources: [
    dev/test/helpers/process-cleanup.js
    dev/test/helpers/backend-harness.js
    dev/docs/knowledge/tests.md
    dev/scripts/tests.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Tests must not assume their host: eight failure mechanisms

Conclusion: the first CI runs (Ubuntu and Windows, Node 18.17, 20, 22, 24, 100% line and function gate) failed only where a test assumed its host. Five fix rounds, no engine logic changed. Eight lessons are written in `dev/docs/knowledge/tests.md` under "Host independence"; `.github/CONTRIBUTING.md` (Pull requests) states the three author rules: no reliance on global git identity, time zone or CRLF line endings; platform branches through an injected `platform`; one URL per module.

Mechanisms, one line each:
1. Time zone: `-0` differs from `0` under `Object.is`; `+ 0` normalizes. `assert.equal` coerces, so it is not the failing assertion.
2. Git identity: every test commit passes `-c user.name` and `-c user.email`; the engine passes its own.
3. Line endings: `readTracked` in `dev/scripts/artifacts.js` normalizes CRLF; multi-line anchors need normalization, single-line ones do not.
4. Platform: `inject.platform || process.platform` in backend call modules and `samePath(a, b, platform)` in `repository.js`; tests pass the platform explicitly.
5. Reaping: a killed grandchild answers signal 0 until reaped (init reaps late on a loaded host). Wait with `waitUntil` (10 s cap); pid files with `readPidFile` (30 s cap).
6. Sandbox removal: `removeSandbox` (exported from `dev/test/helpers/backend-harness.js`) retries EBUSY, EPERM, ENOTEMPTY for 30 s; wait for the child pid first.
7. Coverage: one module instance per URL; per-instance data appears in `SF:` records of the lcov reporter.
8. Local runs: `capc 10 npm run test:serial`; full local gate is `node dev/scripts/tests.js --coverage --serial`.

Open, listed not fixed:
- A. Direct `rmSync` is left on purpose where no child can still hold the path: single files and in-process temp roots. A directory used by a child process goes through `removeSandbox`. Unit and e2e files were not checked case by case.
- B. Host-specific expectations, by design: `process-cleanup.test.js` (`process.platform === 'win32' ? [] : ['SIGKILL']`), `runtime.pin-lock.test.js` (`/proc` branch on Linux), `core/process/locks.test.js` (`'dead'` on Linux, `'unknown'` elsewhere), the Windows fake shims in `claude-orphan-verdict.test.js`, `claude-timeout-kill.test.js`, `helpers/fake-codex.js`, `helpers/fake-rush.js`. Each host runs its own branch; the other branch runs only on its own host.
- C. Short `waitFor` caps of 5 s in `cost-1`, `cost-2`, `liveness-cost`, `settle-failure`, `runtime.locks`; not changed. In `cost-1` and `runtime.locks` they wait for ESRCH of a direct child, which Node's child-process handling reaps, so the Linux late-reap case does not apply. In `cost-2` and `settle-failure` they wait for a backend call to start (`startCalls`), which a loaded host can delay; `cost-2` already uses 20 s for the first send.
- D. Six lifecycle unit tests (`unit/lifecycle/birth`, `meta`, `session`, `tasks`, `wake/detach`, `wake/wake`) import engine modules with `?suffix` while the engine imports the same modules plainly: the mechanism 7 hazard. Changing them changes module-state sharing; needs an lcov check per file first.

State on 2026-12-22: all eight CI jobs pass with these rules.
