# Prompt send: user -> coordination

- kind: send
- from: user
- to: coordination
- session: main
- time: 2026-12-09T17:52:54+01:00
- chain: coordination
- task slug: delegate-task
- brief file: tasks/2026-12-09-1652-delegate-task.md
- caller: owner

---

Task #33 (stage 6): `delegate task`, so an agent can hand a task to any node below it, and an agent can no longer address nodes outside its own subtree.

Your git worktree: `worktrees/delegate-task` on branch `feature/delegate-task` (path relative to the project root; from your cell it is `../../worktrees/delegate-task`). It starts from the current `main` (tree format 3, shared git, caller identity, policy block, `--json`, `subtree`, prompt journal). Write only there. Do not touch the main checkout or other worktrees. Do not commit, do not push, do not run tests, builds or npm: the parent runs everything and reports back. First re-read your notes, then `lib/foundation/state/caller.js`, `lib/views/subtree/scope.js`, `commands/dispatch.js`, `lib/lifecycle/wake/`, `lib/work/tasks.js`, `lib/work/prompts/`, `lib/views/json.js`.

Decision of the tree owner (do not reopen): delegation has two kinds. Delegating a TASK does not create a node; the addressee is any descendant of the delegating agent. (Delegating an area creates a node and needs the senior's approval; that is a later task, #34.) The chain of agents must know about it: the prompt journal already writes a copy in every cell on the path.

Today an agent that is allowed to run the engine (policy `agent_engine=allow`) can still call `send`, `relay` and `task open` on ANY node, which lets it spend on and write into nodes that are not its business. That has to be closed together with the new command.

Wanted (acceptance):
1. `delegate task <address> --task <slug> [--session <name>] [--json]`, the brief body on stdin (same stdin rules as `send --task`). It does what `send --task` does (writes a durable brief into the target's `tasks/`, sends it, returns the answer) and adds provenance: the brief header and the prompt record say who delegated (the caller's address) and through which chain of nodes. Use the existing brief writer and `send` path; do not fork a second implementation. Exit codes as `send`. `--json` as the `send --json` document, plus `delegated_by` and `chain`.
2. Scope for an agent caller: `<address>` must be a STRICT descendant of the caller (`x/y` may delegate to `x/y/z` and `x/y/z/w`, never to itself, a sibling, an ancestor, or a node of another branch). Otherwise exit 1 with a message that names the rule. The owner (user or harness) may delegate to any node, with `delegated_by` recorded as `user`. An unknown address is exit 3 as usual.
3. The same scope rule applies to an agent caller on `send`, `relay` (both legs), `task open`, `task done`, `task list`, `task resolve` and `session new`/`session close`/`session list` for a node: strict descendants only (an agent managing its own sessions on ITSELF stays allowed: say how you decide each case). `up` stays as it is (child to parent). `log`, `status`, `runs`, `cost`, `subtree` stay readable on the caller itself and its descendants; extend the scope refusal to them only if `subtree`'s existing rule already does so; list in your report exactly what an agent can read and write after your change. The owner is never restricted.
4. Nested call safety, because the delegating agent is itself inside a backend call: a target that is busy answers with the usual busy exit (7), never a wait that could deadlock; the delegating agent's own session lock is not touched; a cycle is impossible by construction (down only), but add a guard against an agent targeting a node on its own chain upward. Budgets: the target's and its ancestors' caps apply at admission as for any call (read how admission walks the ancestors; do not change it), and the cost of the delegated call is booked to the target, nothing is booked twice.
5. The system prompt paragraph that exists for `agent_engine=allow` (engine-built; see `lib/foundation/backend-call/prompt.js` and `agent-env.js`) gains a short statement of what an agent may do: look at its subtree (`subtree`), delegate a task down (`delegate task`), ask its parent (`up`); and that nodes outside its subtree are refused. With the default policy the prompt stays byte-identical to today.
6. The on-disk format does not change (a brief header line is content, not format); confirm in your report. The artifact check compares the command table in `skills/agent/SKILL.md` with the dispatcher, its flags and its unknown-command message: add the new command everywhere it looks.
7. Same change, no leftovers: unit tests (scope rule table per command for agent and owner, provenance in the brief and the record, strict descendant only, busy target, unknown address, the prompt paragraph only under `allow`), an end-to-end test through the real entry with the test stub: an owner call, an agent call to a child, an agent call refused outside its subtree; `skills/agent/SKILL.md` (table row and the "who may run what" paragraph), `skills/agent/references/json-output.md`, the knowledge page `dev/docs/knowledge/coordination.md` (300-line limit; shorten elsewhere), `dev/docs/CHANGELOG.md`. Keep every file within the structure gate (500 lines per code file, 7 entries per directory; check entry counts before adding files; `birth/impl.js` is at 500). `npm run check:artifacts` must still pass; fixtures must not write real absolute paths into a tracked tree.

Non-goals: no node creation (area delegation is #34); no `--detach`, no waiting for results (#39: do not build a second async mechanism now); no change of limits or admission.

Report back on task #33: the files you changed, the scope table (command by command, agent versus owner), how provenance appears in the brief and the record, the format confirmation, the tests you added, and anything you could not verify.

---
(Durable copy of this brief: tasks/2026-12-09-1652-delegate-task.md — in your own working directory. Reread it whenever you need the original wording; it outlives this conversation.)
