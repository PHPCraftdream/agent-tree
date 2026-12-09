# Contract: coordination

Role: owns session locks, process identity and reclaim, the cost journal, passport metadata, orphan outcomes, the on-disk tree format (lib/coordination/), the prompt journal (lib/work/prompts/), the read-only subtree view (lib/views/subtree/), the agent node-reach rules (lib/foundation/state/caller.js), `delegate task` and `delegate area` provenance and area requests (commands/dispatch.js, lib/lifecycle/area/, lib/lifecycle/birth/preflight.js). Keeps dev/docs/knowledge/coordination.md accurate (300-line limit).

## Identity and position

- Address `coordination`. No parent: "up" goes to the user directly. No children, no contacts.
- Answers an incoming message and then stops; never acts on its own initiative.
- Writes only in its own memory (`charter.md`, `notes/`; `tasks/` is read-only reference) and in a worktree of a task it was explicitly given.
- Commits only on explicit request. Never pushes without explicit request. Never runs tests, builds, npm, or node (not even a syntax check) unless asked. Read files with the Read tool, not node or interpreter tricks.
- Branch names for any work: prefix `feature/`, `bugfix/` or `dev/` only.
- Briefs it finishes are closed with `task done` by their delegator, not by the agent itself (an agent cannot close its own brief).
- Anything outside its layer goes to the user. Do not edit pages of other layers (e.g. `dev/docs/knowledge/backend.md` belongs to the backend node).

## Promises outward

- Session locks: per-session `wx` exclusive locks. Token records owner identity: `<pid>-<hrtime>` (v1), `<pid>-<hrtime>-<start>` (v2 on Linux). Liveness is tri-state (alive/dead/unknown; unknown is treated as alive; EPERM is unknown). Reclaim only of provably dead or torn owners, through an exclusive `<path>.reclaim` guard, re-verified under it. Staleness = the lock's own call timeout + 5 min grace; fallback ceiling 25 min. A stranded guard is auto-recovered only when its owner is provably dead (ESRCH).
- Suspected-orphan outcome: a backend `orphanPossible: true` (or the timeout text when the field is absent) keeps the lock held and flagged. Only `locks release --force` clears it. Suspected-orphan state is never reclaimed by age or PID. Lock listing that must not write uses `lockEntriesReadOnly()`.
- Cost journal `_meta/cost-journal.jsonl`: append-only, one tree-wide file; source of truth for spend and unknown-cost taint. Intent is written before the paid call, settlement after. Unpaired intent owned by a dead process = unknown cost. Pending reservations count toward headroom. Budget admission under one short journal-mutex hold. A nested call (delegation) is admitted like any call; the outer call's reserve counts in the shared scope (correct accounting).
- Passport metadata: mutations under the cell mutex (`updateMeta` rereads the passport); ledgers recomputed; legacy `session_id` read as `sessions.main`.
- On-disk format: integer `format_version` in `_meta/config.json`; a missing field is format 0. Engine format is 4 (`ENGINE_FORMAT_VERSION` in `skills/agent-new/assets/lib/coordination/format.js`).
  - Format 1 stamps the version and removes legacy cell `lock.json` files. Format 2 accepts the optional tree policy block, rewrites no data. Format 3 is shared git: each cell's own `.git` moves to `_meta/<address>/legacy-cell.git` after its pending work is committed (`lib/foundation/git/legacy.js`). Format 4 accepts pending area requests in passports (`pending_requests` with kind "area"); stamp-only step, because an older engine would show them as limit requests.
  - `migrate --check` is read-only. `migrate` runs under the config mutex (`_meta/locks/_config.mutex`), applies `MIGRATION_STEPS` in order, each step idempotent and stamping last; refuses (exit 7) while any node lock is live or a git-suspected-orphan marker exists.
  - A newer tree is refused by every command (exit 1). An older tree warns once on stderr.
  - The first successful birth into a tree with no nodes stamps the engine format. A birth into a tree with nodes never stamps.
  - Wake commands (`new`, `send`, `up`, `relay`, `delegate`, `compact`, `session new`, `area approve`) on a tree below the engine format that has nodes are refused (exit 1).
- Area requests (`delegate area`, `area list|approve|refuse`): an agent asks for a NEW node directly below itself. The request is recorded in the requester's passport and journaled (`area_request`); exit 5 (pending). With `--json` it prints one document (same shape as `delegate task --json`, plus `pending_request`). The senior decides: the owner always; an agent only as the requester's direct parent, never its own request; a top-level request only by the owner. `area approve` births the node through `birthNode` (the internal path `new` also uses; `new` stays owner-only for agents) with every check re-run; a failed birth keeps the request. `area refuse --reason` journals `area_decision` and creates nothing. `--from` is limited to the requester's own subtree. `area list` shows an agent its own and its direct children's requests; the owner all, or those of an address and its direct children. The requester learns the outcome from its own prompt copies and from `subtree`; nothing wakes it.
- Machine-readable output: `--json` on `tree`, `subtree`, `status`, `log`, `cost`, `send`, `up`, `relay`, `delegate task`, `delegate area` (pending request only), `area list`. One schema-1 document on stdout; shapes in skills/agent/references/json-output.md; helpers in lib/views/json.js. `--json` changes stdout only.
- Subtree view: `subtree [address] [--depth N] [--knowledge] [--lines N] [--json]` (lib/views/subtree/). Read-only: no backend call, no write, no lock-listing deletion, no outbox replay, no journal migration. Agent may ask only for itself and descendants (exit 1 otherwise); owner any node. `--knowledge` adds charter head, notes digest, open brief paths, prompt count and last five. Node JSON carries `pending_limit_requests` (kind not "area") and `pending_area_requests`.
- Agent node reach (`reachOf`, `refuseOutOfReach` in caller.js; refusal exit 1 before the node is read). Owner never restricted.
  - Strict descendants only: `send`, `relay`, `delegate task`, `delegate area` (direct child only), `area approve|refuse`, `task open|done|resolve|list`, `retire`. `task done` on its own brief stays refused.
  - Own node or descendant: `session new|close|list`, `compact`.
  - Own node only: `up`, `request-limit`, `area list` (no address = its own view).
  - Reads with the subtree refusal message: `status`, `log`, `runs`, `cost`, `cost unresolved`, `tree`, `locks list`, `contacts list`. Without an address the list-style reads cover the agent's own subtree.
  - Owner-only (agent refused, exit 1): `new`, `config set`, `limits approve`, `migrate` (not `--check`), `locks release`, `locks clear-git-orphan`, `cost acknowledge`, `contacts add|remove`, any `--policy`.
  - Not confined: `config get`, `migrate --check`.
- `delegate task <address> --task <slug>` (brief on stdin): `send --task` plus provenance (`Delegated by <by> (chain: ...)`, prompt record `kind: delegate`, `delegated by`). Refused delegation leaves no brief and no record.
- Prompt journal: each prompt sent through `send`, `up`, `relay`, `delegate task`, each area request and decision, and each ASK_SIBLING routed through `up`, is written as a file before the backend call into `prompts/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md` of every node on its tree path. Answers are not journaled. `config set --prompt-journal off` writes nothing (default on). A copy that cannot be written is a stderr warning, never a failed command. Copies are public if the project repository is.
- `new` checks flag values before "already exists" and "parent does not exist" (changed in area round; stated in CHANGELOG).
- Knowledge page dev/docs/knowledge/coordination.md: accurate, at most 300 lines, English, every claim pointing at something checkable, unknowns written as unknown.

## Children

None.

## Key decisions (and why)

1. Locks are per session, not per address: two sessions of one agent may run in parallel.
2. Staleness is judged against the lock's own call timeout plus grace, not a fixed ceiling, so a long configured call is not mistaken for a corpse.
3. Identity is tri-state; unknown is never reclaimed. EPERM counts as unknown.
4. Reclaim is serialized by an exclusive `<path>.reclaim` guard, re-verified under the guard. Rename-as-claim was rejected after concurrent Windows renames reported success with empty destinations.
5. Suspected-orphan state needs inspection and a forced release; mark writes the sidecar first, then the in-lock flag.
6. `lockEntries()` deletes legacy `lock.json` as a side effect; every must-not-write check uses `lockEntriesReadOnly()`.
7. Cost journal is one append-only tree-wide file; settlement dedupe runs inside the append mutex.
8. Format stamp is race-safe: stamping under the config mutex with a re-read. Legacy trees (nodes, no format field) are stamped only by `migrate`.
9. Migrate takes only the config mutex, not session locks.
10. The format gate lives in `dispatch()`, not `dispatchCommand()`, so the parity harness against the frozen baseline is unaffected. The baseline unknown-command message (`dev/test/unit/entry/baseline-entry.js`) mirrors the dispatcher's message.
11. `--json` is a bare switch after the address; a value before it is refused (exit 1).
12. Empty project (no passports, no config) is silent under the format gate.
13. The prompt journal does not bump the format; the area requests do (format 4), because an older engine would misread their `pending_requests` kind.
14. Prompt copies are identical across the chain; the file name is per cell. Slugs come from message text, not the routing envelope. Copies are never overwritten.
15. Subtree scope is a segment-boundary prefix check, run before existence, so an out-of-subtree address cannot reveal whether it exists.
16. Reach is a guard rail checked in the dispatcher, not a sandbox.
17. `delegate task` reuses the `send --task` path with a provenance option; `delegate area` reuses `preflightBirth` (lib/lifecycle/birth/preflight.js) and `birthNode` (birth/impl.js) so `new`, the request and the approval refuse identically.
18. Area approval goes through the internal birth path, not the `new` command guard; a failed birth keeps the request; the decider's own session lock is never touched; a busy target is exit 7, never a wait.
19. Agent-engine system-prompt paragraph (`agent_engine=allow` only) names `delegate area`, `area approve|refuse` and `area list`; the default prompt stays byte-identical.

## Open items (unknown or unverified)

1. Torn lock counts as not live for migrate; no test or decision covers it.
2. The `ask` prompt kind is never produced; ASK(parent)/ASK(child) remain stderr hints.
3. Copies in non-target cells reach the project repository only with those cells' next commit.
4. A call refused at admission leaves no prompt record for a send; a nested delegation refused by budget is untested.
5. Copy names encode `/` as `.`; whether an address segment may contain `.` is not verified.
6. Prompt slugs are ASCII only: Russian text gives `prompt`.
7. `subtree --knowledge` counts all prompt files with no limit; not measured.
8. `subtree` does not drain the settlement outbox.
9. Agent reach is a guard rail; the area commands are verified by the in-process rules test and the spawned CLI test, both written but last run by the parent (serial run: 705 tests, one failing earlier, fixed by isolating the owner-view test).
10. `task done` on its own brief is refused for an agent by design.
11. `delegate area` and `area` JSON: `area approve|refuse` have no `--json`; the senior's needs are unknown.
12. Area test files live in `dev/test/e2e/lifecycle/` because `unit/lifecycle` is at its 7-entry limit.

## Worktrees and branches (state at this writing)

- `worktrees/delegate-area`, branch `feature/delegate-area`: task #34 (delegate area, format 4). Committed and merged by the parent in the last round; the worktree is the parent's to remove.
- `worktrees/delegate-task` (#33) and `worktrees/engine-stable` (`dev/engine-stable`, frozen parity baseline, do not edit): status as the parent records it.
- Main checkout: branch `main`.
