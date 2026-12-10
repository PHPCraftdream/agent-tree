# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-10T07:17:52+01:00
- chain: coordination
- task slug: coverage-coordination
- brief file: tasks/2026-12-10-0617-coverage-coordination.md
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
`worktrees/coverage-coordination` on branch `bugfix/coverage-coordination` (from your cell: `../../worktrees/coverage-coordination`). Do not touch the main checkout or other worktrees; do not commit; do not push.

Files (all under skills/agent-new/assets/ unless noted):
- lib/coordination/format.js, lib/views/migrate.js, lib/views/json.js, lib/lifecycle/area/backend.js, lib/lifecycle/area/decide.js, lib/lifecycle/area/list.js, lib/lifecycle/area/request.js, lib/work/prompts/record.js, lib/views/subtree/nodes.js, lib/lifecycle/wake/commands.js, lib/views/display/config.js, lib/views/display/session.js, commands/dispatch.js, lib/lifecycle/birth/impl.js, lib/foundation/state/caller.js

dispatch.js  uncovered lines:  214
format.js  uncovered lines:  25-26 34-35 44-45 47-54 79-87 92-94 97-99 131-134 143-152
caller.js  uncovered lines:  41
backend.js  uncovered lines:  38 47-48 54-55 60-68
decide.js  uncovered lines:  13-14
list.js  uncovered lines:  40-50
request.js  uncovered lines:  27-31 43-46
impl.js  uncovered lines:  243-247
commands.js  uncovered lines:  260-263
config.js  uncovered lines:  82-87
session.js  uncovered lines:  
json.js  uncovered lines:  93 111-118 140-148
migrate.js  uncovered lines:  48-66
nodes.js  uncovered lines:  19-22
record.js  uncovered lines:  44-46 82-83 91-92 95-96 98-106 109-111 117-119

---
(Durable copy of this brief: tasks/2026-12-10-0617-coverage-coordination.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
