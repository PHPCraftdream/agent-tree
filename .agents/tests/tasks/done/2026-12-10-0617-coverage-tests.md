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
`worktrees/coverage-tests` on branch `bugfix/coverage-tests` (from your cell: `../../worktrees/coverage-tests`). Do not touch the main checkout or other worktrees; do not commit; do not push.

Files:
- dev/scripts/artifacts.js, dev/scripts/promote.js

artifacts.js  uncovered lines:  306-308 314-315
promote.js  uncovered lines:  75 254-257 260-269 285-286

Note: these are scripts with injectable runners; the existing unit tests live in dev/test/unit/tooling/.

<!-- agent-tree-close:start d0a01cdfeff946353d599e564629aeaa332c2b501ecca20689adcd2a71228353 -->

---

## Report (2026-12-22 09:58)

Coverage reached 100 percent and CI enforces it.

## Executor claim

~~~ktav
checkpoint: doc-da5ba291-ecfc-8088-abe0-6faabe901e85
revision: a03819da67007e25cb5e997f8f4c1406289e857a338d483eca2b9b795cd648e7
goal: CI proves every change on Node 18.17-24 on Ubuntu and Windows
done: [
    coverage gate at 100 percent
    one job first and then seven
    second memory pilot
]
decisions: [
    ci-first-job-then-matrix
    memory-comparison-needs-hidden-fact
]
verification: CI run 51017543301: 8 of 8 jobs passed
next_step: Repeat the pilot pair for tests with a prompt that does not mention AGENT_TREE_CALLER
~~~

## Acceptance

~~~ktav
by: owner
verification: CI run 51013730428 on main passed all 8 jobs; the coverage step requires 100 percent of lines and functions on Node 22 and 24.
ci: passed
no_knowledge_update: The rule was already in the notes and docs; this only closes the brief.
~~~

<!-- agent-tree-close:end -->
