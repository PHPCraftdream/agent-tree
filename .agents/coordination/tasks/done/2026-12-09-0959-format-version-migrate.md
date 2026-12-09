Task #47 (stage 0b): version the on-disk format of the agent tree, so an engine can tell whether a tree matches it and artifacts left by older engine versions get upgraded instead of lingering.

Your git worktree for this task: `worktrees/coordination-migrate` on branch `node/coordination-migrate` (path relative to the project root; from your cell it is `../../worktrees/coordination-migrate`). Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push, do not run tests, builds or npm: the parent runs the test suite after you report.

Why: the project is being developed with its own tool. The tree under `.agents/` is already live and was made by an engine that has no notion of a format version. The repository must never keep artifacts that an old version could produce and the new one cannot handle.

Wanted behavior (acceptance):
1. The tree records its format as an integer `format_version` in `.agents/_meta/config.json`. The engine has a constant for the format it writes; set it to 1 with this change. A config with no such field is format 0 (a tree made before this change).
2. `migrate --check` is read-only. It prints the tree format and the engine format. Exit 0 when they are equal. Exit 1 when a migration is needed, and exit 1 with a clear "upgrade the engine" message when the tree is NEWER than the engine.
3. `migrate` applies ordered, idempotent steps from the tree's format up to the engine's. Step 0 to 1 stamps `format_version`; add any real shape fix you find necessary and list it. Re-running is a no-op. It must not run while any node lock is live (refuse with the usual busy exit code).
4. Every other command refuses with exit 1 on a tree whose format is newer than the engine (an old engine must not corrupt a new tree). On a tree older than the engine, commands keep working but print one stderr line pointing to `migrate`.
5. Same change, no leftovers: unit tests following the repository's conventions under `dev/test/`, the `migrate` rows in `skills/agent/SKILL.md` (command table and exit-code meaning if needed), and the knowledge page `dev/docs/knowledge/coordination.md` if an invariant or a reference there changes. Keep every file within the repository's size limits for code (check `dev/scripts/` for the gates before you finish; do not run them, read them).

Non-goals: no new config fields besides `format_version`; no change to journal, lock or passport semantics; no network.

Report back on task #47: the files you changed, the design choices you made (especially where migrate gets its lock and how "live lock" is detected), which tests you added and what each proves, anything you could not verify, and any trap you found.

---

## Follow-up 1 (2026-12-09 10:29) — parent ran capc 10 npm test on the worktree: 7 failures of 472, two certainly from this change

Task #47, follow-up. The parent ran `capc 10 npm test` on `worktrees/coordination-migrate`: 472 tests, 7 failed. Failing: `a live node lock refuses the whole run with exit 7 and changes nothing`, `cmdNew: parent-passport birth record hits the cell-mutex deadline once, lands on the retry`, and five slow process tests (spawn watchdog; timeout tree-kill and launchFailed; settlement outbox replay; runtime liveness-cost; legacy pin-token compatibility; "fresh pending intents: cost reads fast"; "round-P1 no-op taskkill"). Same worktree, same rules (no commit, no push, no tests or builds by you).

Two defects are yours, and the rest are probably the second one's consequence:

1. A refused `migrate` must change nothing. Today the live-lock scan goes through `lockEntries()`, which deletes `_meta/<address>/lock.json` as a side effect, so a refused run still removed gamma's legacy lock file (test `migrate.test.js` line 86). Make the live-lock scan strictly read-only (a read-only listing, option or separate reader, in the locks code). Leave the existing delete-on-read behavior of `locks list` as it is. Keep that test asserting "changes nothing".

2. A tree created by this engine is never stamped, so it counts as format 0 forever. In a fresh sandbox the second command prints "tree format 0 is older than this engine" to stderr, and every test that drives real engine runs through `dev/test/helpers/backend-harness.js` and asserts on output sees that extra line (the `cmdNew ... retry` test fails exactly that way at `postcall-birth-session-compact.test.js` line 144). Requirement: a tree created by this engine is format 1 from its first node. Stamp `format_version` at the first successful birth when the tree had no nodes before. Never stamp a tree that already has nodes (an old tree still needs `migrate`). An empty project (no passports, no config) prints nothing from the gate. Add unit tests for: first birth stamps; a birth into an existing unstamped tree does not stamp; an empty project stays silent.

If an existing test builds a tree by hand with passports and no config (it models a legacy tree), say so in your report; do not silently stamp it unless that test is about something else, in which case stamp through one shared helper. Do not touch the five slow process tests; the parent reruns the whole suite after your change and investigates whatever still fails.

Report back on task #47: files changed, how the first-birth stamp decides "the tree had no nodes before" and why it is race-safe with two simultaneous first births, which tests you added, and anything unverified.

---

## Report (2026-12-09 16:00)

Verified by the parent: merged (01b7643), format gate and migrate used live.
