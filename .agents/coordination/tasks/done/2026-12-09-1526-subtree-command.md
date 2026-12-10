Task #32 (stage 4): a `subtree` command, so any agent (or the owner) can get the structure, the statuses and the knowledge of a subtree of the agent tree.

Your git worktree: `worktrees/subtree` on branch `feature/subtree-command` (path relative to the project root; from your cell it is `../../worktrees/subtree`). It starts from the current `main` (tree format 3, shared git, `--json` output, caller identity). Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push, do not run tests, builds or npm: the parent runs everything and reports back. First re-read `dev/docs/knowledge/coordination.md`, your own notes, and the code you need: `lib/views/display/read.js` (`tree`, `status`), `lib/views/json.js`, `lib/foundation/state/caller.js` (who is calling), `commands/dispatch.js`.

Why: the project's goal is a tree of persistent agents under any harness. An agent in the middle of the tree must be able to see what lives below it: which nodes exist, what state they are in, and what each of them knows, so that it can decide where work belongs and read the right files. The owner of the tree must see the same for any node.

Wanted (acceptance):
1. `subtree [<address>] [--depth N] [--knowledge] [--json]`. Without an address: for an agent caller (the caller function already exists) its own address; for the owner the whole tree. It lists the node itself and its descendants, to `--depth N` levels when given (default: all).
2. Per node (status): full address, role, state (active or retired), depth relative to the starting node, parent, children (full addresses), busy (and the busy label as the tree view shows it), number of sessions, last use time, number of calls, cost in USD with the unknown-cost flag, number of open task briefs, number of pending limit requests.
3. With `--knowledge`, per node: the cell's `charter.md` (first lines up to a cap, default 40 lines, `--lines N` to change; a flag for it is fine), the list of files under `notes/` with size and the first heading line or first sentence of each, and the open brief file names under `tasks/`. It reads files of the cell directly; a missing file is simply absent, never an error. Paths in the output are relative to the project root, so a harness or an agent can open them. Retired nodes are shown too, marked.
4. Scope for an agent caller: only its own subtree (itself and descendants). Asking for a sibling, an ancestor or any node outside it is refused with exit 1 and a clear message (an agent that is "x/y" may ask for "x/y" and "x/y/..." only). The owner may ask for any address. An unknown address is the usual exit 3. The command only reads; it makes no backend call and no write (check that it does not trigger the lock listing's legacy `lock.json` deletion: use the read-only reader).
5. Text output: an indented tree with one status line per node; with `--knowledge` the digest under each node. `--json`: one document with `schema: 1` and a `nodes` array carrying the same fields (and `charter`, `notes`, `open_tasks` objects when `--knowledge`); write the shape into `skills/agent/references/json-output.md` next to the others.
6. The on-disk format does not change; confirm that in your report.
7. Same change, no leftovers: unit tests (shape, depth limit, scope refusal for an agent caller in each direction, owner sees any address, retired node, missing charter, `--knowledge` caps, the read-only guarantee), an end-to-end test through the real entry with a test stub tree, the command table in `skills/agent/SKILL.md` and `COMMAND_FLAGS` in `lib/foundation/state/args.js` (the artifact check compares the table with the dispatcher and flags; also add the command to the dispatcher's unknown-command message, which the check keeps in sync), the knowledge page `dev/docs/knowledge/coordination.md` (300-line limit; shorten elsewhere), a `dev/docs/CHANGELOG.md` line under Unreleased. Keep every file within the structure gate (500 lines per code file, 7 entries per directory; `lib/views/display` may be full: check the entry counts and place a new file where there is room). `npm run check:artifacts` must still pass.

Non-goals: no delegation; no writes; no new on-disk data; no change of `tree`/`status` output.

Report back on task #32: the files you changed, the document shape in short, how the scope rule is implemented, the format confirmation, the tests you added, and anything you could not verify.

---

## Follow-up 1 (2026-12-09 15:37) — parent: structure clean; unit suite 508 of 513 pass; 3 fail

Task #32, follow-up. The parent staged your files and ran `check:structure` (clean) and the whole unit suite serially: 513 tests, 3 fail. Same worktree, same rules (no commit, no push, no running anything).

1. "parity: dies on unknown command": the frozen `dev/test/unit/entry/baseline-entry.js` carries the old `Commands: ...` text. You added `subtree` to the dispatcher message, so the baseline must list it too (same one-word fix the parent made when `migrate` was added; the baseline is a transcription of behavior, and a new command is an intended change). Update it, in the same position.
2. "display facade exposes every read-only command": the test lists what `lib/views/display.js` exports; read it and update it for your new export, or if the facade is the wrong place for `subtree`, decide and say why.
3. "the repository has no artifact findings": NOT yours. It reports `.agents/backend/tasks/2026-12-09-1224-tree-policy.md:12: npm script "names" is not defined`. Since shared git, node briefs are tracked by the project repository and the artifact check now reads them; the parent fixes the rule in a separate branch. Ignore this failure.

Also: yes, update your own charter and notes after the merge; the parent will tell you.

Report back on task #32: one short paragraph on items 1 and 2.

---

## Follow-up 2 (2026-12-09 15:58) — parent: full serial run on your branch merged with main: 636 tests, 1 fails

Task #32, follow-up. The parent merged `main` into your branch (so the artifact fix is in) and ran the whole suite serially: 636 tests, 635 pass, 1 fails. Same worktree, same rules (no commit, no push, no running anything). The full output is in `.rush/serial-subtree.clean` (read it from the line "failing tests:").

`dev/test/e2e/interface/subtree-cli.test.js` line 38, "subtree through the real entry: owner view, knowledge, agent scope and refusal": an assertion compares a value with `null`, and the actual value is the charter object of `root/child` (`{ lines: ['# Contract: root/child', ...], path: '.agents/root/child/charter.md', shown_lines: 15, total_lines: 15, truncated: false }`). The birth through the real entry creates a charter for every node, so a node that "has no charter" does not exist in this scenario. Decide which side is wrong: if the test meant a node WITHOUT a charter, the setup must remove that file before the call (and the unit test for the missing charter already covers the pure path); if the test expected the wrong node, fix the expectation. Keep what the test proves.

Report back on task #32: one short sentence.

---

## Report (2026-12-09 16:00)

Verified by the parent: merged (ace3383), serial suite 636 tests 0 fail, live check as owner and as an agent (scope refusal exit 1).
