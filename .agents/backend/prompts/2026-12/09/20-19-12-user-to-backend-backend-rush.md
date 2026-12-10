# Prompt send: user -> backend

- kind: send
- from: user
- to: backend
- session: main
- time: 2026-12-09T20:19:12+01:00
- chain: backend
- task slug: backend-rush
- brief file: tasks/2026-12-09-1858-backend-rush.md
- caller: owner

---

Task #43, follow-up. Good report: the evidence table and the honest `permissionModel` are what the contract asks for. Same worktree, same rules (the parent runs tests; you may run `node --check` and small rush probes under the earlier rules; no commit, no push).

The parent ran the AGENT_TREE probe you were blocked on: with `AGENT_TREE_PROBE=zebra-42` set in the environment of `rush run`, the agent's bash tool printed `zebra-42` (`rush run --role fast --json`, one process, tool call `bash` once, exit_reason `end_turn`). So the environment of the rush process DOES reach the agent's shell. Record that as live evidence.

Decisions on your questions:
1. `permissionModel: 'none'`: approved, with the registry change and the contract README text. State plainly in the README that `none` means the adapter can enforce no restriction at all.
2. Unenforced restrictions must never be silent. Change the engine as follows (this is allowed to touch the policy admission code; keep it small and tested): a backend module may export `policyEnforced` (the keys for which it can ENFORCE the restrictive value, for example the `deny` of `agent_engine` and `agent_push`); `policyKeys` keeps its present meaning (keys whose relaxed value the adapter can realize). Claude enforces all three: `policyEnforced` lists all three. Rush: `policyKeys` lists all three (relaxing means "do not deny", which rush satisfies, and the environment reaches the agent, see below), `policyEnforced` lists none. At birth and at `session new`, for every key whose resolved value is restrictive and is not in the backend's `policyEnforced`, the engine refuses before any billed work (exit 1) with a message that names the keys and says the restriction would exist only as prompt text, UNLESS the operator passes `--backend-opt policy-unenforced=ack` (add it to the known options validation of that path; the acknowledgement is stored with the session like any backend option, so `session list` shows it). Owner-only for an agent caller as `new` and `session new` already are for creation. A tree whose default policy has restrictive values therefore needs the acknowledgement for every rush node: that is intended.
3. `envKeys`: declare it for rush now (live-verified). Then `agent_engine=allow` works on rush, and the reach rules and owner-only list in the engine are what restrict the agent, as for any backend. Say in the knowledge page that the shell tool of a rush agent is not scoped by the adapter.
4. Models that route through a local Claude CLI with a permission-bypass flag: yes, refuse them, but do not hard-code a list of short codes. Resolve the effective model of the call with a read-only rush command (take the one that lists or resolves models and their providers, for example `rush models list` or `state`; read the help), cache the answer for the life of the process, and refuse when the resolved provider is the Claude CLI harness; if the resolution itself fails, refuse with a message (fail closed). Test it with the fake rush. If no read-only resolution exists, say so and propose the narrowest alternative.
5. Your charter and notes: the parent will send a status message after the merge; write only in the worktree until then.

Also: the registry/contract tests, the knowledge page (300-line limit) and the README need the `policyEnforced` and the acknowledgement option; `check:artifacts`, `check:structure` and `check:embedded` must pass.

Report back on task #43: one paragraph: what changed in the engine core, the new tests, anything unverified.

---
(Follow-up 1 on tasks/2026-12-09-1858-backend-rush.md — the whole task, including this round, is in that one file in your own working directory.)
