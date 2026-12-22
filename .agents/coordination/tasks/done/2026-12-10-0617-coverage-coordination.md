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

## Follow-up 1 (2026-12-10 06:27) — round 2: union measurement, dispatch.js, config.js, session.js, impl.js, record.js

Task #45 (coordination part), round 2. Your round 1 is committed on `bugfix/coverage-coordination` (keep working in the same worktree, do not commit). Accepted: the new files, the seam-free approach, and the honest table.

The CI counts the UNION of all test files, so measure each remaining file with every test file that touches it, as CI does: `capc 10 node --test --experimental-test-coverage --test-coverage-include="skills/agent-new/assets/<path>.js" <every test file that imports or runs it>` (find the files with a search; run them in one command; one measurement at a time). Report the union numbers. Same rules as before (real tests, no ignore pragmas, in-process, your own test files, time box this call).

Do, in this order:
1. Measure the union for `lib/views/json.js`, `lib/views/subtree/nodes.js`, `lib/lifecycle/wake/commands.js`, `lib/work/prompts/record.js` and `lib/foundation/state/caller.js`; close any gap.
2. `commands/dispatch.js` (lines 196-201, 219-222, 226-234, 239-244, 274-276, 280-286, 307-308 and 214): in-process tests that call `dispatchCommand` (and `dispatch`) with substituted dependencies, as `dev/test/unit/entry/dispatch.test.js` and `parity.test.js` do; look at how they inject. Cover each command branch that is reachable.
3. `lib/views/display/config.js` lines 82-87 and `lib/views/display/session.js` (functions): a test that calls `cmdConfig` and the session commands in process. The argv problem you hit: these modules read the parsed args at import time from `state.js`; look at how other unit tests set `process.argv` and import a fresh module instance with a `?query` specifier (the birth tests do), and use that.
4. `lib/lifecycle/birth/impl.js` lines 243-247 (refusal branches of the slot reservation) and `lib/work/prompts/record.js` lines 44-46 and 103-104: you say they need a race or a failure injection. A small dependency seam (like `repositoryDeps`, `runsDeps` that the backend node added in the same task: a default-valued object of functions the module calls, which a test replaces) is the accepted way: add the seam with its default equal to today's behavior, change nothing else, and test the branch. For `impl.js` check first that the file stays within 500 lines (move code out if needed, it is at the limit). If a branch is truly impossible to reach by design, say why and delete it instead.

Report back on task #45 (coordination, round 2): the union table for every file of your list with the exact command pattern, files added or changed, seams added, dead code removed, and anything still below 100 percent with the reason.

---

## Follow-up 2 (2026-12-10 06:46) — round 3: the last function in dispatch.js

Task #45 (coordination part), round 3, small. Round 2 is committed on `bugfix/coverage-coordination`; same worktree, do not commit. Accepted: every table row, the seams, and the `.gitignore` incident handling (good that you noticed and restored it; keep every test that touches birth on a sandbox `--cwd`).

One function is left: `onAnswer` inside `runChildOf` in `skills/agent-new/assets/commands/dispatch.js` (functions 96.97 percent). It runs only in the detached child (`--run-detached`). Cover it in process: call `dispatchCommand` (or the exported function that reaches `runChildOf`) with the internal switch and the environment marker that `detach.js` expects, substituted dependencies and a fake backend registered the way `dev/test/unit/lifecycle/wake/detach.test.js` does (read that file first: it already drives the child part in process, with a real descriptor in a temp tree; reuse its helpers, do not duplicate them), so that the answer callback fires. If `runChildOf` can only be reached through `process.exit` or process-global state, add the smallest seam (a default-valued dependency, as you did for the others) and test through it.

After that, measure `commands/dispatch.js` once more with the union of every in-process test file that imports it (same command pattern as in round 2) and report the numbers. Also run the full list of YOUR new and changed test files once more together, to confirm they pass in one run: `capc 10 node --test <files>`.

Report back on task #45 (coordination, round 3): the union result for `dispatch.js`, the seam if you added one, and the combined run result. Short.

<!-- agent-tree-close:start 1bc614d8986fda9024ed6c5aa8fd7f4ea9c46dc034afe5d6669295414d7586c6 -->

---

## Report (2026-12-22 09:58)

Coverage reached 100 percent and CI enforces it.

## Executor claim

~~~ktav
checkpoint: doc-aa851a7c-9fb1-0856-5be7-9321b0c80dfe
revision: 2913f6ee1746eb9ea7b560f1da645dbabe6b0062bae5beed18ee5a0ee114400b
goal: Memory in files that survives lost sessions and a change of harness
done: [
    plan portable-memory sections 1-15
    tree migrated to format 7
    live run on Claude Code and Codex
]
decisions: [
    files-are-the-memory
    format-7-rollback
    refusal-before-work
    control-by-epoch-and-token
    mcp-owner-is-explicit
]
verification: integrity check: 57 documents and 0 errors after the migration; CI run 51017543301: 8 of 8 jobs passed
next_step: Show what each note is about in recovery show, then repeat the pilot question
~~~

## Acceptance

~~~ktav
by: owner
verification: CI run 51013730428 on main passed all 8 jobs; the coverage step requires 100 percent of lines and functions on Node 22 and 24.
ci: passed
no_knowledge_update: The rule was already in the notes and docs; this only closes the brief.
~~~

<!-- agent-tree-close:end -->
