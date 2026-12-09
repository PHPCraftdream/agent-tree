# Test-writing lessons from #37/#38a/#41

Conclusion: most failures in this task were test defects or outdated fixtures, not engine bugs. Check the test first.

1. Check the test's own order of operations before blaming the engine. The merge-abort test in shared-git.test.js ran steps in the wrong order; the engine was right.
2. Regexps in assertions must escape literal characters. The unescaped regexp in runtime.p3-polish.test.js was a test defect. When the engine wording changes, update the expectation but keep every kill-confirmation assertion.
3. Fixtures that wake a node need a current format. A hand-built passport or a tree stamped format 0 is refused by the new wake gate. Stamp format through ONE shared helper that writes `format_version: ENGINE_FORMAT_VERSION`. Do not scatter literals.
4. A config-only fixture (`config set` before the first birth) is valid: a tree with no node has no nested cell, and the first birth stamps format 0 to 3. A fixture that makes `config set --policy` on a tree that already has nodes below format 2 is correctly refused; test the refusal, do not work around it.
5. Derive format numbers from ENGINE_FORMAT_VERSION or named constants, so a future bump cannot flip "newer than the engine" cases.
6. A sandbox that needs commits gets a repository at its root: `makeSandbox({ gitRepo: true })`. Do not weaken what the test proves to make it pass.
7. Source-shape tests (reading function source) break on any rewrite. Prefer a behavior check; if a shape check stays, make it check the property it meant (e.g. the project .gitignore is written atomically), not the current text.
8. Tests that prove a trap must use a real repo state (merge in progress, unmerged path, detached HEAD), not a flag. Assert that no `add` ran, not only the final index state.

## Detached runs (#39): process tests that spawn detached children

Conclusion: a detached child outlives the command that started it. Every test must collect its run before its sandbox goes away.

1. Wait every run to a terminal state before `sb.cleanup()` (`runs wait`, timeout 60). A child that outlives its sandbox writes into a deleted tree.
2. Wait on an observable effect with a bounded poll (stub `end` count, 100 x 100 ms), not a fixed sleep.
3. Never kill a detached child by image name. If a test must stop one, kill its descriptor pid with its tree (`taskkill /PID <n> /T`), and only after confirming the pid is the child's.
4. The lost case rewrites the descriptor pid to 2147483646, assumed nonexistent. The test then waits for the real child to finish before cleanup. The assumption is stated in the test header.
5. Use the stub seams: `AT_STUB_SLOW_MS` keeps a call running long enough to observe `running` (exit 10).
6. Guard test: `--run-detached` with a made-up run id and no marker must exit 1 and start no call.
7. Assert the start line with the exact regex (`run <id> started on <address>`); it is the contract's wording.
