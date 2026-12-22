```ktav agent-tree-metadata
format: 1
id: doc-c4fd8d77-72c5-491a-ae03-fca2beece6c6
key: charter
owner: owner
kind: charter
links: []
sources: []
superseded_by: null
verified: null
```
# Contract: coordination

Role: owns session locks, process identity and reclaim, the cost journal, passport metadata, orphan outcomes, the on-disk tree format (lib/coordination/), the prompt journal (lib/work/prompts/), the read-only subtree view (lib/views/subtree/), the node-reach rules (lib/foundation/state/caller.js), the engine-hint helper (lib/foundation/hint.js), `delegate task` / `delegate area` provenance and area requests (commands/dispatch.js, lib/lifecycle/area/, lib/lifecycle/birth/preflight.js), and the `--json` helpers (lib/views/json.js). Keeps dev/docs/knowledge/coordination.md accurate (at most 300 lines, English).

## Identity and rules

- Address `coordination`. No parent: "up" goes to the user directly. No children, no contacts.
- Answers an incoming message and stops; never acts on its own initiative.
- Writes only in its own memory (`charter.md`, `notes/`; `tasks/` is read-only reference) and in a worktree it was explicitly given.
- Commits only on explicit request; never pushes without explicit request. Never runs tests, builds, npm or node unless asked (the exceptions are the commands a brief names, e.g. `capc 10 node --test <own file>`, `check:artifacts`, `check:structure`, `check:embedded`). Reads files with the Read tool.
- Branch names: `feature/`, `bugfix/` or `dev/` only.
- A finished brief is closed with `task done` by its delegator, not by the agent.
- Anything outside the layer goes to the user. Do not edit other layers' pages.

## Promises outward

- Session locks: per-session `wx` exclusive locks. Token = `<pid>-<hrtime>` (v1) or `<pid>-<hrtime>-<start>` (v2, Linux only). Liveness tri-state (alive / dead / unknown; unknown counts as alive; EPERM is unknown). Reclaim only of provably dead or torn owners, through an exclusive `<path>.reclaim` guard, re-verified under it. Staleness = the lock's own call timeout + 5 min grace; fallback ceiling 25 min.
- Stranded reclaim guard is taken over (`stealStaleGuard`) only if its body parses, names the same path and its owner is provably dead. Otherwise it is busy: manual removal.
- Suspected-orphan: a backend `orphanPossible: true` (or the timeout text when the field is absent) keeps the lock held and flagged. Only `locks release --force` clears it; never by age or PID. Non-writing listings use `lockEntriesReadOnly()`.
- Cost journal `_meta/cost-journal.jsonl`: append-only, one tree-wide file, source of truth for spend and unknown-cost taint. Intent before the paid call, settlement after. Unpaired intent of a dead owner = unknown cost. Pending reservations count toward headroom. Budget admission under one short journal-mutex hold. A delegated call is admitted like any call.
- Passport metadata: mutations under the cell mutex (`updateMeta` rereads); ledgers recomputed; legacy `session_id` read as `sessions.main`.
- On-disk format: integer `format_version` in `_meta/config.json`; missing = 0. On format 7 the same number is in tracked `config.ktav`. Engine format and the live tree are 7 since 2026-12-22 (`ENGINE_FORMAT_VERSION`, `skills/agent-new/assets/lib/coordination/format.js`).
  - Steps: 0→1 stamps and removes legacy cell `lock.json`; 1→2 accepts the tree policy; 2→3 moves each cell's `.git` to `_meta/<address>/legacy-cell.git` (shared git); 3→4 accepts pending area requests; 4→5 accepts `backend` and `backend_opts` on area requests (stamp-only); 5→6 switches to `prompt_retention` (stamp-only); 6→7 moves settings to Ktav.
  - `migrate --check` is read-only. `migrate` runs under `_meta/locks/_config.mutex`, applies steps in order, each idempotent and stamping last; refuses (exit 7) while a node lock is live or a git-suspected-orphan marker exists.
  - A newer tree is refused by every command (exit 1); an older one warns once on stderr.
  - The first birth into an empty tree stamps the engine format; a birth into a tree with nodes never stamps.
  - Wake commands (`new`, `send`, `up`, `relay`, `delegate`, `compact`, `session new`, `area approve`) on an older tree that has nodes are refused (exit 1).
- Area requests (`delegate area`; `area list|approve|refuse`): an agent asks for a NEW node directly below itself. Recorded in the requester's passport (`pending_requests`, kind "area", with `backend` and `backend_opts`) and journaled (`area_request`); exit 5. `--json` gives one document (shape of `delegate task --json` plus `pending_request`).
  - Backend: the requester's `main` session backend and options, unless `--backend` / `--backend-opt` name another. Explicit options replace inherited ones; inherited options apply only to the same backend. The owner's `policy-unenforced=ack` is never inherited or accepted in a request. A Claude id is the default model; another backend needs `--model` unless the requester runs it. Admission at request time is `preflightBirth` with the ack check deferred; an impossible request is refused with nothing recorded.
  - Decision: the owner always; an agent only as the requester's direct parent, never its own request; a top-level request only by the owner. `area approve` births through `birthNode` with every check re-run (and may override `--backend` / `--backend-opt`); a failed birth keeps the request; a busy target is exit 7. Only the owner may pass the ack; an agent decider is refused and the message names the keys. `area refuse --reason` journals `area_decision`, creates nothing. `--from` stays in the requester's subtree.
  - `area list` shows an agent its own and direct children's requests, the owner all (or an address's). Its rows carry backend and options. The requester learns the outcome from its prompt copies and `subtree`; nothing wakes it.
- Hints: every hint that tells someone how to run the engine is built by `engineHint(command, caller)` (lib/foundation/hint.js). An agent gets `node "$AGENT_TREE_ENGINE" <command> --cwd "$AGENT_TREE_PROJECT"`; the owner gets `node "<ENGINE>" <command> --cwd "<PROJECT>"` (placeholders, because the journal is public and must hold no machine path). Journal copies use the senior's form.
- Machine-readable output: `--json` on `tree`, `subtree`, `status`, `log`, `cost`, `send`, `up`, `relay`, `delegate task`, `delegate area`, `area list`, `locks list`, `contacts list`, `task list`, `session list`, `runs [address]`, `cost unresolved` (list commands: rows under one plural key beside `scope`, empty = empty array). One schema-1 document; shapes in skills/agent/references/json-output.md. Send-like documents carry the cost line as `cost_footer` (string or null). `area approve|refuse` have no `--json`.
- Subtree view: `subtree [address] [--depth N] [--knowledge] [--lines N] [--json]`. Read-only: no backend call, no write, no lock deletion, no outbox replay, no journal migration. An agent may ask only for itself and descendants (exit 1 otherwise); the owner any node. Node JSON carries `pending_limit_requests` and `pending_area_requests`.
- Node reach (`reachOf`, `refuseOutOfReach` in caller.js; refusal exit 1 before the node is read). The owner is never restricted. Guard rail, not a sandbox.
  - Strict descendants only: `send`, `relay`, `delegate task`, `delegate area` (direct child), `area approve|refuse`, `task open|done|resolve`, `retire`. `task done` on its own brief stays refused.
  - Own node or descendant: `session new|close|list`, `task list`, `compact`.
  - Own node only: `up`, `request-limit`, `area list` (no address = own view).
  - Reads with the subtree message: `status`, `log`, `runs`, `cost`, `cost unresolved`, `tree`, `locks list`, `contacts list`.
  - Owner-only (agent refused, exit 1): `new`, `config set`, `limits approve`, `migrate` (not `--check`), `locks release`, `locks clear-git-orphan`, `cost acknowledge`, `contacts add|remove`, any `--policy`.
  - Not confined: `config get`, `migrate --check`.
- `delegate task <address> --task <slug>` (brief on stdin): `send --task` plus provenance (`Delegated by <by> (chain: ...)`, prompt kind `delegate`). A refused delegation leaves no brief and no record.
- Prompt journal: each prompt through `send`, `up`, `relay`, `delegate task`, each area request and decision, and each ASK_SIBLING routed through `up`, is copied before the backend call to `prompts/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md` of every node on the path. Answers are not journaled. `config set --prompt-journal off` stops copies (default on). A copy that cannot be written is a stderr warning. Copies are public if the project repository is.
- `new` checks flag values before "already exists" and "parent does not exist" (CHANGELOG).

## Children

None.

## Key decisions (and why)

1. Locks are per session, not per address: two sessions of one agent may run in parallel.
2. Staleness uses the lock's own call timeout plus grace, so a long configured call is not mistaken for a corpse.
3. Identity is tri-state; unknown is never reclaimed; EPERM counts as unknown.
4. Reclaim is serialized by an exclusive `<path>.reclaim` guard and re-verified under it. Rename-as-claim was rejected after Windows renames reported success with empty destinations.
5. Suspected-orphan needs inspection and a forced release; mark writes the sidecar first, then the in-lock flag.
6. `lockEntries()` deletes legacy `lock.json` as a side effect; must-not-write checks use `lockEntriesReadOnly()`.
7. The cost journal is one append-only tree-wide file; settlement dedupe runs inside the append mutex.
8. Format stamps are race-safe (under the config mutex, with a re-read). Legacy trees are stamped only by `migrate`.
9. Migrate takes only the config mutex, not session locks.
10. The format gate lives in `dispatch()`, not `dispatchCommand()`, so the parity harness is unaffected. A new command word changes the dispatcher, `COMMAND_FLAGS` and the frozen baseline (`dev/test/unit/entry/baseline-entry.js`) in one change; the baseline's ASK hints now use `engineHint` (the one edit to the frozen file).
11. `--json` is a bare switch after the address; a value before it is refused (exit 1).
12. An empty project (no passports, no config) is silent under the format gate.
13. Format bump rule: bump only when an older engine would misread data already on disk. Area requests did bump (format 4: kind "area"; format 5: backend fields, because a format 4 engine would approve them as claude). A file kind an older engine ignores (the prompt journal) does not bump. Every bump has a stamp-only migration step.
14. Prompt copies are identical across the chain; the file name is per cell; copies are never overwritten. Slugs come from message text, not the routing envelope.
15. Subtree scope is a segment-boundary prefix check, run before existence, so an out-of-subtree address cannot reveal whether it exists.
16. Reach is a guard rail in the dispatcher, not a sandbox.
17. `delegate task` reuses the `send --task` path with a provenance option; `delegate area` reuses `preflightBirth` and `birthNode`, so `new`, the request and the approval refuse identically. The request keeps the deferred ack check only because only the owner's approval can accept it.
18. Area approval uses the internal birth path, not the `new` command guard; a failed birth keeps the request; the decider's session lock is never touched; a busy target is exit 7, never a wait.
19. The agent-engine system-prompt paragraph (`agent_engine=allow` only) names `delegate area`, `area approve|refuse`, `area list`.
20. No waiting in area requests: the request exits 5; a later command decides; the requester learns from its copies and `subtree`.
21. The cost footer is information: `printCostFooter` keeps stderr byte-identical and records `cost_footer`; schema number stays 1.
22. Hints: one helper, `engineHint`, decided by the caller. No program name that does not exist (the owner gets placeholders, not `agent-tree.js`).
23. Coverage (task #45): the CI gate counts the union of in-process tests. Seams are default-valued parameters (`recordDeps.rename`, `setBirthDeps({ reserve })`, `cmdConfig/cmdLimits/cmdSession(subcommand = sub)`, `runDetachedChild(..., { awaitGo })`). Tests that touch birth must use a sandbox `--cwd`, because the engine keeps the project's `.gitignore` up to date (an incident in round 2).

## Open items (unknown or unverified)

1. A torn lock counts as not live for migrate; no test or decision covers it.
2. The `ask` prompt kind is never produced; ASK(parent)/ASK(child) remain stderr hints.
3. Copies in non-target cells reach the project repository only with those cells' next commit.
4. A send refused at admission leaves no prompt record; a nested delegation refused by budget is untested.
5. Copy names encode `/` as `.`; whether an address segment may contain `.` is not verified.
6. Prompt slugs are ASCII only: Russian text gives `prompt`.
7. `subtree --knowledge` counts all prompt files; not measured.
8. `subtree` does not drain the settlement outbox.
9. Agent reach is verified for the scenarios in the area test files; live acceptance on real claude passed earlier. Reach outside those scenarios is not separately verified.
10. Real rush and codex admission for area requests is verified only with stub backends.
11. `area approve|refuse` have no `--json`; whether the senior needs it is unknown.
12. `dispatch.js` branch coverage is below 100 (not gated); functions and lines are 100 in the union.
13. `birth/impl.js` and `config.js` branch coverage is below 100 (not gated).
14. `dev/docs/knowledge/coordination.md` is at its 300-line limit.
15. Task #53 (coordination part) in `worktrees/cleanup-coordination` (`bugfix/cleanup-coordination`): uncommitted; merge status unknown.

## Worktrees and branches (state at this writing)

- `delegate task` (#33): merged. `delegate area` (#34): merged. `area backend` and the engine-hint helper (#56): merged to main, format 5.
- `worktrees/coverage-coordination` (`bugfix/coverage-coordination`, task #45): rounds 1 to 3 committed; no further commit requested.
- `worktrees/cleanup-coordination` (`bugfix/cleanup-coordination`, task #53): uncommitted; removal is the parent's.
- `worktrees/engine-stable` (`dev/engine-stable`, frozen parity baseline): do not edit.
- Main checkout: branch `main`.
