Task #40 (stage 5): the prompt journal, so the chain of agents knows about every message that passes through it.

Your git worktree: `worktrees/prompt-journal` on branch `feature/prompt-journal` (path relative to the project root; from your cell it is `../../worktrees/prompt-journal`). It starts from the current `main` (tree format 3, shared git, `--json`, `subtree`, caller identity). Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push, do not run tests, builds or npm: the parent runs everything and reports back. First re-read your notes and `dev/docs/knowledge/coordination.md`, then the code that composes and dispatches messages: `lib/lifecycle/wake/` (`send`, `up`, `relay`, the ASK / ASK_SIBLING routing), `commands/dispatch.js`, `lib/work/tasks.js`, `lib/foundation/state/caller.js`.

Decision of the tree owner (do not reopen): the chain of agents has to know about delegation and messages, so every prompt that goes through the tree is written as a file, in sub-folders by day inside folders by month, and every node on the path of the message gets its own copy in its own cell. The owner asked for the time in file names to use dashes too (no run-together digits).

Wanted (acceptance):
1. Layout. Inside a cell: `prompts/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md`. Month folder `2026-12`, day folder `09`, time `16-59-35` (24 hour, all separators are dashes). Time is LOCAL time (the date folders follow the local date); the file header carries the full ISO time with the UTC offset. `<from>` and `<to>` are addresses with `/` written as `.` (so `backend.db`), and `user` when the owner or a harness sends. `<slug>` is the task slug when the message is a task brief, otherwise a short sanitized slug of the first words of the text (at most 40 characters, lowercase, dashes). Same-second collisions get a numeric suffix; a file is never overwritten.
2. What is recorded: every message a caller addresses to a node through `send`, `up` and `relay`, and every ASK / ASK_SIBLING consultation the engine routes between nodes. Not recorded: engine-made messages (birth, compact, session creation). The record is written BEFORE the backend call, so a failed or killed call still leaves it.
3. Content: a small header (from, to, kind `send|up|relay|ask|ask_sibling`, session, time with offset, the chain as a list of addresses, the task slug and brief file name when there is one, the caller as the caller function reports it) and then the full prompt text. Plain markdown, no front-matter library.
4. The chain and the copies. The chain is the nodes on the tree path from the sender to the recipient inclusive: owner to `a/b` gives `a`, `a/b` (the ancestors of the target; the owner is outside the tree); child to parent gives both; sibling consultation through a parent gives child, parent, sibling; `relay` follows its legs. Every node of the chain gets the same file in its own `prompts/` folder. Write each copy atomically (temp file and rename), under that node's cell mutex when one exists. A failure to write a copy is a warning on stderr, never a failed command, and is itself noted in the header of the copies that did get written.
5. Setting `prompt_journal` in the tree config (`CONFIG_DEFAULTS`): `on` (default) or `off`; `config set --prompt-journal on|off` (`config set` is already owner-only for an agent caller). The knowledge page and `skills/agent/SKILL.md` must say plainly that prompts are tracked by the project repository and are public if the repository is, so the owner can turn it off.
6. `subtree --knowledge` (already merged) gains, per node, the number of recorded prompts and the names of the last five, so a node can see what passed through it.
7. Does the on-disk format change? Decide and justify in your report: a new folder in a cell that an older engine ignores suggests no bump; a new config key with a default also suggests none. If you conclude a bump is needed, add the migration step and say why.
8. While you are in the area: the user-facing string `[task done: ... | committed to the cell's own git]` in `lib/views/display/tasks.js` (line 182) is stale since shared git; say "committed to the project repository" (and look for the same wording in `task open` and elsewhere in user-facing output; comments are not the point).
9. Same change, no leftovers: tests (layout and slug rules, collision suffix, every chain shape, a failed copy is a warning, `prompt_journal=off` writes nothing, a failed backend call still leaves the record, the subtree knowledge addition), an end-to-end test through the real entry with the test stub, `skills/agent/SKILL.md` and `skills/agent/references/json-output.md` where `subtree` is described, the knowledge page `dev/docs/knowledge/coordination.md` (300-line limit; shorten elsewhere), a `dev/docs/CHANGELOG.md` line under Unreleased. Keep every file within the structure gate (500 lines per code file, 7 entries per directory; check entry counts before adding files). `npm run check:artifacts` must still pass; note that it scans tracked `.agents/**` files for machine-specific paths, so the test fixtures must not write real absolute paths into a tracked tree.

Non-goals: no delegation commands (a later task); no answers are journaled, only prompts; no reading or search command (the knowledge digest is enough for now); no write outside the chain's cells.

Report back on task #40: the files you changed, the file layout with one example name, the chain rule per message kind, your format decision, the tests you added, and anything you could not verify.

---

## Follow-up 1 (2026-12-09 16:29) — parent: full serial run on your branch merged with main: 646 tests, 1 fails

Task #40, follow-up. The parent committed your branch, merged `main` into it (the artifact fixes are in) and ran the whole suite serially: 646 tests, 645 pass, 1 fails. Same worktree, same rules (no commit, no push, no running anything). The output is in `.rush/serial-prompts.clean` (read it from the line "failing tests:").

`dev/test/e2e/interface/prompt-journal-cli.test.js` line 95, inside "prompt journal through the real entry: chain copies, kinds, failed call, failed copy, off switch, knowledge": the assertion "the up prompt is named from the child to the parent" gets `undefined` (a `find` over the file names returned nothing). Work out whether the engine wrote the `up` record under a different name than the test looks for (a code bug: check the `from` and `to` of an `up` from `root/child` to `root`, which of the two cells holds the file, and what slug a plain text gets) or whether the test's expected name is wrong. Print the actual listing in your head from the code path before deciding; do not weaken the assertion unless the engine's name is the intended one. Say which it was.

Report back on task #40: one short paragraph.

---

## Follow-up 2 (2026-12-09 16:30) — parent: your slug fix works; the same test now fails one step later on a real crash in subtree

Task #40, follow-up 2. Your slug fix worked: the `up` assertion passes now. The same e2e test (`prompt-journal-cli.test.js`, line 66) fails one step later, and this one is a real engine crash, not a test slip:

`subtree --knowledge` dies with `ENOTDIR: not a directory, scandir '.../project/.agents/root/bad/prompts'` from `readdirSync` in `lib/work/prompts/layout.js` line 62 (`walk`, called by `listPromptFiles`, line 68, from `promptSummary` in `lib/views/subtree/knowledge.js` line 76). The scenario is your own failed-copy fixture: the node `bad` has a FILE named `prompts` where the folder should be. The brief for `subtree` says a missing or unreadable file is never an error for the command, and a read-only listing command must never crash on a damaged cell. Make `listPromptFiles` (and any other new reader of `prompts/`) treat a non-directory, a missing folder and an unreadable entry as "no prompts there" (and still report the damaged node as having none), keep the test as it is, and add a unit test for the reader on each of the three cases.

Also check the writer side for the same blind spot: writing a copy into a cell where `prompts` is a file must stay the warning you already built.

Report back on task #40: one short paragraph.

---

## Report (2026-12-09 16:50)

Verified by the parent: merged (217cb05), serial suite 649 tests 0 fail after three rounds, live record written with the expected name and header.
