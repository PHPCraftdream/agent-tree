# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-10T07:27:43+01:00
- chain: coordination
- task slug: coverage-coordination
- brief file: tasks/2026-12-10-0617-coverage-coordination.md
- caller: owner

---

Task #45 (coordination part), round 2. Your round 1 is committed on `bugfix/coverage-coordination` (keep working in the same worktree, do not commit). Accepted: the new files, the seam-free approach, and the honest table.

The CI counts the UNION of all test files, so measure each remaining file with every test file that touches it, as CI does: `capc 10 node --test --experimental-test-coverage --test-coverage-include="skills/agent-new/assets/<path>.js" <every test file that imports or runs it>` (find the files with a search; run them in one command; one measurement at a time). Report the union numbers. Same rules as before (real tests, no ignore pragmas, in-process, your own test files, time box this call).

Do, in this order:
1. Measure the union for `lib/views/json.js`, `lib/views/subtree/nodes.js`, `lib/lifecycle/wake/commands.js`, `lib/work/prompts/record.js` and `lib/foundation/state/caller.js`; close any gap.
2. `commands/dispatch.js` (lines 196-201, 219-222, 226-234, 239-244, 274-276, 280-286, 307-308 and 214): in-process tests that call `dispatchCommand` (and `dispatch`) with substituted dependencies, as `dev/test/unit/entry/dispatch.test.js` and `parity.test.js` do; look at how they inject. Cover each command branch that is reachable.
3. `lib/views/display/config.js` lines 82-87 and `lib/views/display/session.js` (functions): a test that calls `cmdConfig` and the session commands in process. The argv problem you hit: these modules read the parsed args at import time from `state.js`; look at how other unit tests set `process.argv` and import a fresh module instance with a `?query` specifier (the birth tests do), and use that.
4. `lib/lifecycle/birth/impl.js` lines 243-247 (refusal branches of the slot reservation) and `lib/work/prompts/record.js` lines 44-46 and 103-104: you say they need a race or a failure injection. A small dependency seam (like `repositoryDeps`, `runsDeps` that the backend node added in the same task: a default-valued object of functions the module calls, which a test replaces) is the accepted way: add the seam with its default equal to today's behavior, change nothing else, and test the branch. For `impl.js` check first that the file stays within 500 lines (move code out if needed, it is at the limit). If a branch is truly impossible to reach by design, say why and delete it instead.

Report back on task #45 (coordination, round 2): the union table for every file of your list with the exact command pattern, files added or changed, seams added, dead code removed, and anything still below 100 percent with the reason.

---
(Follow-up 1 on tasks/2026-12-10-0617-coverage-coordination.md — the whole task, including this round, is in that one file in your own working directory.)
