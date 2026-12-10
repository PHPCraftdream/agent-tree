# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-10T07:17:51+01:00
- chain: backend
- task slug: coverage-backend
- brief file: tasks/2026-12-10-0617-coverage-backend.md
- caller: owner

---

Task #45 (acceptance, part 1): bring the coverage of YOUR files to 100 percent of lines and functions, so the CI coverage gate passes.

Why: CI runs `npm run test:coverage` (`node dev/scripts/tests.js --coverage`), which fails below 100 percent of lines and 100 percent of functions over `skills/**/*.js`, `dev/scripts/*.js` and `installer/lib/**/*.js` (Node 22 and newer). The parent ran it locally on the current `main` (serially, under a CPU cap): overall 96.79 percent lines, 92.97 percent functions. The files below are your share of the gaps. The full local report is in `.rush/coverage-run.clean` (read it from the line "start of coverage report"); the per-file gap list the parent extracted is in `.rush/coverage-gaps.txt` (file name and uncovered line ranges).

How coverage is counted: only code that runs INSIDE the test process, from the repository path, is counted. Tests that copy the engine into a temporary sandbox and run it through `spawnSync`, `runEngine` or a detached child execute a COPY at another path, so they prove behavior but add nothing to coverage. The gaps are therefore code that is tested only through such sandbox runs. Close them with in-process unit tests: import the module and call its functions with a temporary tree or injected dependencies (look at how existing unit tests under `dev/test/unit/` do it; `dev/test/helpers/` has the harnesses). Branch coverage is not gated; lines and functions are.

Rules:
1. Real tests that assert behavior. No test that merely calls a function to touch its lines. No `node:coverage ignore` comments, no c8 pragmas. If a line is truly unreachable, delete or simplify the dead code instead (say so in your report); if you believe a defensive branch must stay, test it by injecting the failure.
2. Do not change behavior. If a test shows a bug, report it with the evidence instead of fixing it silently, unless the fix is a one-line obvious error: then fix it and list it.
3. Measure one file at a time: `capc 10 node --test --experimental-test-coverage --test-coverage-include="skills/agent-new/assets/<path>.js" <your test file>` (use your own new or changed test files). You may run your own test files one at a time under `capc 10`; never the whole suite, never `npm test`, never two runs at once. Report each measurement (file, lines percent, functions percent).
4. Keep every file within the structure gate (500 lines per code file, 7 entries per directory; check entry counts before adding a test file; put new unit tests where there is room: `dev/test/unit/` has many sub-folders). Fixtures must not write real absolute paths into a tracked file. `capc 10 npm run check:artifacts` and `check:structure` must still pass. Add a `dev/docs/CHANGELOG.md` line (Added: tests) and, if a knowledge page states a coverage fact, keep it true.
5. Time box: finish within this call (your call timeout is 60 minutes). If you cannot finish, stop at a clean point and report exactly what remains.

Report back on task #45 (your part): the test files you added or changed, a table of file / lines percent / functions percent before and after, dead code removed, bugs found, and anything not covered with the reason.

Your worktree and files:
`worktrees/coverage-backend` on branch `bugfix/coverage-backend` (from your cell: `../../worktrees/coverage-backend`). Do not touch the main checkout or other worktrees; do not commit; do not push.

Files (all under skills/agent-new/assets/ unless noted):
- backends/rush/call.js, backends/rush/envelope.js, backends/shared/run-via-worker.js, lib/foundation/git/legacy.js, lib/foundation/git/repository.js, lib/foundation/state/runs.js, lib/lifecycle/wake/detach.js, lib/lifecycle/wake/runs-wait.js

call.js  uncovered lines:  47-48
envelope.js  uncovered lines:  41-46
run-via-worker.js  uncovered lines:  114-115
legacy.js  uncovered lines:  21 30-32 49-51 58-60 62-63 84-86
repository.js  uncovered lines:  145-147 150-151 177-179 194-195 300-302 305-306 322-324
runs.js  uncovered lines:  29-31 34-35 38-40 44-46 52-54
detach.js  uncovered lines:  31-34 44-46 48-56 69 84-101 106-113 118-131 140-161 164-171 174
runs-wait.js  uncovered lines:  15-21 48-56 58-61 66-74 80-83

Extra, same task: the test "a second --detach to a busy session is refused in the foreground with exit 7 and writes nothing" (dev/test/process/misc/detach-runs.test.js, around line 89) failed once under the slower coverage run: the second `--detach` returned 0 instead of 7, because it was issued before the first child had taken the session lock. Find the real race (what must be true before the second call), make the test wait for that fact with a generous deadline instead of a fixed sleep, and say so in your report. Do not change the engine unless the race is in the engine.

---
(Durable copy of this brief: tasks/2026-12-10-0617-coverage-backend.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
