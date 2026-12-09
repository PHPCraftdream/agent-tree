# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-09T22:48:37+01:00
- chain: coordination
- task slug: docs-guide
- brief file: tasks/2026-12-09-2148-docs-guide.md
- caller: owner

---

Task #42 (stage 9): documentation for the agent tree as an infrastructure that any harness can use, and a consistent public face of the repository. You wrote most of the command surface, so you are the right author; the parent will verify every example by running it.

Your git worktree: `worktrees/docs-guide` on branch `bugfix/docs-guide` (path relative to the project root; from your cell it is `../../worktrees/docs-guide`). It starts from the current `main`. Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push. You may run `capc 10 npm run check:artifacts` and `check:structure` (never the whole suite, never `npm test`). Time box: finish within this call (your call timeout is 60 minutes).

What the project is now (all of it merged and live-tested): an engine for trees of persistent sub-agents. Nodes keep their memory (`charter.md`, `notes/`, `tasks/`, `prompts/`) in `.agents/<address>/`, tracked by the project's own git; service data is in `.agents/_meta/`. Any harness can be a node's backend: Claude Code, rush, Codex (adapters with a declared permission model); agents may run the engine themselves when the tree policy allows, see their own subtree (`subtree`), delegate tasks down (`delegate task`, `--detach`, `runs wait|result`) and ask for new areas (`delegate area`, approved by the senior with `area approve|refuse`, the user for a root); a prompt journal records every message through the chain; tree format versions with `migrate`; the owner promotes a frozen engine copy with `npm run promote`. The principle: the engine offers tools and records; it does not limit harnesses.

Wanted (acceptance):
1. A new reference `skills/agent/references/integration.md` titled for harness authors and tree operators, in English, structured and short enough to read (aim for 250 to 350 lines): (a) the model in one page: nodes, cells, `_meta`, addresses, tree format; (b) the CLI contract: how to call (`node <engine> <command> --cwd <project>`, stdin for messages, `--json` documents with `schema: 1`, exit codes including 5, 7 and 10), with the shapes pointing to `references/json-output.md` instead of repeating them; (c) who may do what: owner versus agent, the environment variables an agent receives and when, the reach table and the owner-only list, in a table taken from the code, not from memory; (d) delegation: tasks, areas, the approval protocol, the prompt journal layout and the public-repository warning, `subtree`; (e) long calls: `--detach`, `runs wait|result`, timeouts of the call (`--backend-opt timeout`, `compact --backend-opt`), why nodes should be compacted after big tasks (cost grows with context); (f) backends: the three adapters in one table (permission model, what it enforces, `policyKeys`, `policyEnforced`, `envKeys`, cost reporting, known limits with the evidence level: live, test, documentation, unknown), the `policy-unenforced=ack` rule, and a pointer to `skills/agent-new/assets/backends/README.md` for writing a new adapter; (g) operating the tree: budgets and limits, `cell_commits` and the shared git, tree format and `migrate`, backups, `promote` and `stable/*` tags; (h) a short section "Developing this project with its own tree" with the working rules that proved themselves: one worktree and branch per task (branch names start with `feature/`, `bugfix/` or `dev/`), a written brief per task, nodes write only in their worktree and do not commit, the parent runs the suite serially under a CPU cap (`npm run test:serial`), merges, promotes, closes the brief with `task done` and sends the node a status note so its charter stays true.
2. Every command, flag, exit code and file path in the guide is verified against the code (dispatcher, `COMMAND_FLAGS`, `skills/agent/SKILL.md` tables, `references/json-output.md`, the backend modules). Where the code and an existing doc disagree, the code wins: fix the doc in the same change and list it in your report. No machine-specific paths; no claims of "works" without the evidence level.
3. Root `README.md`: the "Status" and "What it looks like" parts reflect the real state (a tree of persistent agents for any harness; the features above in a short list; the three adapters; the limits stated honestly, for example codex's sandbox on Windows is unverified); link to the guide. Keep the license, status and structure facts that are still true. `.github/CONTRIBUTING.md`: a short pointer to the guide section on developing with the tree.
4. `skills/agent/SKILL.md` and `skills/agent-new/SKILL.md` link the guide where a user would need it (they are instructions for the calling assistant; keep them tight, do not duplicate the guide). The `skills/agent/references/` folder keeps its existing files.
5. The knowledge page index `dev/docs/knowledge/README.md` and your own notes need nothing from you now; the parent will send a status note after the merge.
6. `dev/docs/CHANGELOG.md`: one line under Unreleased. `npm run check:artifacts` checks relative links, `npm run` names and private paths: it must pass. Keep every file within the structure gate; markdown line limits only apply to the knowledge pages.

Non-goals: no code changes (if you find a bug or a wrong message while documenting, list it in your report instead of fixing it); no change to the design notes in `dev/docs/design/`.

Report back on task #42: the files you changed, the sections of the guide in one line each, the documents you corrected because the code disagreed, the bugs or odd messages you found, the runs you made, and anything you could not verify.

---
(Durable copy of this brief: tasks/2026-12-09-2148-docs-guide.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
