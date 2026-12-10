Task #38a: make the engine know WHO calls it, give agents what they need to call it, and keep the tree owner's decisions out of an agent's hands.

Your git worktree: `worktrees/caller` on branch `feature/caller-identity` (path relative to the project root; from your cell it is `../../worktrees/caller`). It starts from the current `main`, which has the tree policy block (`agent_engine`, `agent_push`, `initiative`), tree format 2, `promote` and `check:artifacts`. Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push, do not run tests, builds or npm: the parent runs everything and reports back. Re-read `dev/docs/knowledge/backend.md` and the backend contract (`skills/agent-new/assets/backends/README.md`) first.

Why: when a tree's policy sets `agent_engine=allow`, an agent may run the engine itself (to look at its subtree, and later to delegate). Today the engine cannot tell an agent from the tree owner, so an agent could change policy, limits or the budget. Your own previous report named this the key risk. The engine must also hand an agent what it needs to call it, without the agent guessing paths.

Wanted (acceptance):
1. Caller resolution, one function in one place, used by the command dispatcher: (a) `AGENT_TREE_CALLER=<address>` in the environment means that agent (the address must be valid and exist, otherwise refuse with exit 1: a forged or stale value must not fall back to the owner); (b) otherwise, a working directory inside `<agents-root>/<address>/` of an existing cell means that agent; (c) otherwise the caller is the owner (user or harness). Everything else in the engine can ask "who is the caller" through this function.
2. Agent environment: the engine passes the backend call a new optional parameter `env` (extend the backend contract in `backends/README.md`; the Claude adapter merges it into the environment of the process it spawns, and a backend that cannot pass environment must say so through the same kind of declaration as `policyKeys`). Contents: `AGENT_TREE_ENGINE` (absolute path of the engine entry that is running), `AGENT_TREE_PROJECT` (the project directory), `AGENT_TREE_ADDRESS` and `AGENT_TREE_CALLER` (the node's own address). Passed only when the node's resolved policy has `agent_engine=allow`; with the default policy the spawned process, its argv and its environment stay exactly as today.
3. When `agent_engine=allow`, the system prompt gains one short paragraph (engine-built, as the `initiative` text is): how to call the engine with these variables, in the form `node "$AGENT_TREE_ENGINE" <command> --cwd "$AGENT_TREE_PROJECT"`, and which commands an agent may use. With the default policy the prompt is byte-identical to today.
4. Owner-only commands: refuse with exit 1 and a clear message when the caller is an agent: `config set`, `limits approve`, `migrate` (but not `migrate --check`), `locks release`, `locks clear-git-orphan`, `cost acknowledge`, and any command carrying `--policy` (including `new --policy`). `request-limit` stays allowed: it is how an agent asks. Everything else stays allowed for agents for now (scoping an agent to its own subtree belongs to a later task; say so in your report and in the knowledge page).
5. Be honest in code comments and docs: this is a guard rail against accidents, not a security boundary, like the other denies in the project. An agent with Bash can still edit files.
6. The on-disk format does not change; confirm that in your report (new environment variables and a refusal rule do not alter config or passports).
7. Same change, no leftovers: unit tests (caller resolution for all three cases and the forged-value refusal; env present only under `allow`; adapter argv unchanged under the default policy; each owner-only refusal and `request-limit` allowed; prompt paragraph present only under `allow`), the notes in `skills/agent/SKILL.md` (who may run what) and `skills/agent-new/SKILL.md` if needed, the backend contract README, `dev/docs/knowledge/backend.md` (300-line limit), a `dev/docs/CHANGELOG.md` line under Unreleased. Keep every file within the structure gate (500 lines per code file, 7 entries per directory; `birth/impl.js` is already at 500: do not add to it). `npm run check:artifacts` must still pass.

Non-goals: no scoping of agent targets to a subtree; no `--json`; no new commands.

Report back on task #38a: the files you changed, where the caller function lives and how the dispatcher uses it, the format confirmation, the tests you added, and anything you could not verify.

---

## Follow-up 1 (2026-12-09 13:15) — parent: artifacts, structure and unit suite clean (452 pass); answers to your questions

Task #38a, follow-up. The parent staged your work and ran `check:artifacts`, `check:structure` and the whole unit suite serially: all clean (452 pass, 0 fail). Same worktree, same rules (no commit, no push, no running anything).

Answers to your questions:
1. Open flags: yes, option (b), and one step further. Until the delegation tasks exist, an agent must not create nodes through `new` at all: creating an area has to go through the senior's approval, which `new` bypasses. Make `new` owner-only for an agent caller (the refusal message says that creating a node from an agent will be done through delegation, not directly). Keep the budget, depth and fanout flags owner-only wherever they exist (`new`, `config set`). `session new`, `send`, `up`, `relay`, `compact`, `retire`, `request-limit` and the read commands stay open for agents for now. Add this to the owner-only table in the code, the tests (an agent calling `new` is refused with and without limit flags), the "who may run what" note in `skills/agent/SKILL.md`, the knowledge page and the CHANGELOG line.
2. Leaving the cell with `cd`: accepted as a guard rail (option a). Keep it documented as you did.
3. Your three design choices are accepted.

Report back on task #38a: one paragraph with the diff and anything unverified.

---

## Report (2026-12-09 16:00)

Verified by the parent: merged (9b7aac2), serial suite 569 tests 0 fail, live acceptance on a real agent (env present, config set refused, exit 1).
