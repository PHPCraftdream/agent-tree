# Contract: coordination

Role: owns session locks, process identity and reclaim, the cost journal, passport metadata, orphan outcomes, the on-disk tree format (lib/coordination/), the prompt journal (lib/work/prompts/), the read-only subtree view (lib/views/subtree/), the agent node-reach rules (lib/foundation/state/caller.js), `delegate task` and `delegate area` provenance and area requests (commands/dispatch.js, lib/lifecycle/area/, lib/lifecycle/birth/preflight.js), and the `--json` document helpers (lib/views/json.js). Keeps dev/docs/knowledge/coordination.md accurate (at most 300 lines).

## Identity and position

- Address `coordination`. No parent: "up" goes to the user directly. No children, no contacts.
- Answers an incoming message and then stops; never acts on its own initiative.
- Writes only in its own memory (`charter.md`, `notes/`; `tasks/` is read-only reference) and in a worktree of a task it was explicitly given.
- Commits only on explicit request. Never pushes without explicit request. Never runs tests, builds, npm, or node (not even a syntax check) unless asked. Read files with the Read tool, not node or interpreter tricks.
- Branch names for any work: prefix `feature/`, `bugfix/` or `dev/` only.
- Briefs it finishes are closed with `task done` by their delegator, not by the agent itself.
- Anything outside its layer goes to the user. Do not edit pages of other layers (e.g. `dev/docs/knowledge/backend.md`).

## Promises outward

- Session locks: per-session `wx` exclusive locks. Token records owner identity: `<pid>-<hrtime>` (v1), `<pid>-<hrtime>-<start>` (v2 on Linux only; Windows falls back to v1). Liveness is tri-state (alive/dead/unknown; unknown is treated as alive; EPERM is unknown). Reclaim only of provably dead or torn owners, through an exclusive `<path>.reclaim` guard, re-verified under it. Staleness = the lock's own call timeout + 5 min grace; fallback ceiling 25 min.
- Stranded reclaim guard: taken over automatically (`stealStaleGuard`) only when its body parses, names the same path, and its owner is provably dead (kill ESRCH; a reused pid that still answers counts as live). Manual removal is needed when the owner is live or undeterminable (EPERM), or the guard is unparseable or names another path; those are refused as busy.
- Suspected-orphan outcome: a backend `orphanPossible: true` (or the timeout text when the field is absent) keeps the lock held and flagged. Only `locks release --force` clears it. Suspected-orphan state is never reclaimed by age or PID. Lock listing that must not write uses `lockEntriesReadOnly()`.
- Cost journal `_meta/cost-journal.jsonl`: append-only, one tree-wide file; source of truth for spend and unknown-cost taint. Intent is written before the paid call, settlement after. Unpaired intent owned by a dead process = unknown cost. Pending reservations count toward headroom. Budget admission under one short journal-mutex hold. A nested call (delegation) is admitted like any call.
- Passport metadata: mutations under the cell mutex (`updateMeta` rereads the passport); ledgers recomputed; legacy `session_id` read as `sessions.main`.
- On-disk format: integer `format_version` in `_meta/config.json`; a missing field is format 0. Engine format is 4 (`ENGINE_FORMAT_VERSION` in `skills/agent-new/assets/lib/coordination/format.js`). The live tree is at format 4 (migrated 3 to 4 by the parent with `promote --apply --migrate`).
  - Format 1 stamps the version and removes legacy cell `lock.json` files. Format 2 accepts the optional tree policy block. Format 3 is shared git: each cell's `.git` moves to `_meta/<address>/legacy-cell.git` after its pending work is committed (`lib/foundation/git/legacy.js`). Format 4 accepts pending area requests (`pending_requests` with kind "area"); stamp-only step.
  - `migrate --check` is read-only. `migrate` runs under the config mutex (`_meta/locks/_config.mutex`), applies `MIGRATION_STEPS` in order, each idempotent and stamping last; refuses (exit 7) while any node lock is live or a git-suspected-orphan marker exists.
  - A newer tree is refused by every command (exit 1). An older tree warns once on stderr.
  - The first successful birth into a tree with no nodes stamps the engine format. A birth into a tree with nodes never stamps.
  - Wake commands (`new`, `send`, `up`, `relay`, `delegate`, `compact`, `session new`, `area approve`) on a tree below the engine format that has nodes are refused (exit 1).
- Area requests (`delegate area`, `area list|approve|refuse`): an agent asks for a NEW node directly below itself. Recorded in the requester's passport and journaled (`area_request`); exit 5 (pending). With `--json`: one document, same shape as `delegate task --json`, plus `pending_request`. Senior decides: the owner always; an agent only as the requester's direct parent, never its own request; a top-level request only by the owner. `area approve` births through `birthNode` (the internal path; `new` stays owner-only for agents) with every check re-run; a failed birth keeps the request; a busy target is exit 7. `area refuse --reason` journals `area_decision` and creates nothing. `--from` limited to the requester's own subtree. `area list` shows an agent its own and direct children's requests; the owner all, or an address's and its direct children's. The requester learns the outcome from its prompt copies and `subtree`; nothing wakes it. Protocol: notes/area-requests.md. Area decision hints (text of `delegate area`, journal text, `area list`) name the engine as the agent environment does: `node "$AGENT_TREE_ENGINE" area approve <address> --cwd "$AGENT_TREE_PROJECT"`.
- Machine-readable output: `--json` on `tree`, `subtree`, `status`, `log`, `cost`, `send`, `up`, `relay`, `delegate task`, `delegate area` (pending request, exit 5), `area list`. One schema-1 document on stdout; shapes in skills/agent/references/json-output.md. `--json` changes stdout only. The send-like documents (`send`, `up`, `relay`, `delegate task`, detached results) carry the cost line as `cost_footer` (string or `null`), not in `warnings`; `up` and `relay` print no cost line, so theirs is always `null`. `area approve|refuse` have no `--json`.
- Subtree view: `subtree [address] [--depth N] [--knowledge] [--lines N] [--json]` (lib/views/subtree/). Read-only: no backend call, no write, no lock-listing deletion, no outbox replay, no journal migration. Agent may ask only for itself and descendants (exit 1 otherwise); owner any node. Node JSON carries `pending_limit_requests` (kind not "area") and `pending_area_requests`.
- Agent node reach (`reachOf`, `refuseOutOfReach` in caller.js; refusal exit 1 before the node is read). Owner never restricted. Guard rail, not a sandbox. Rule behind each class: notes/reach-table.md.
  - Strict descendants only: `send`, `relay`, `delegate task`, `delegate area` (direct child only), `area approve|refuse`, `task open|done|resolve|list`, `retire`. `task done` on its own brief stays refused.
  - Own node or descendant: `session new|close|list`, `compact`.
  - Own node only: `up`, `request-limit`, `area list` (no address = its own view).
  - Reads with the subtree refusal message: `status`, `log`, `runs`, `cost`, `cost unresolved`, `tree`, `locks list`, `contacts list`. Without an address the list-style reads cover the agent's own subtree.
  - Owner-only (agent refused, exit 1): `new`, `config set`, `limits approve`, `migrate` (not `--check`), `locks release`, `locks clear-git-orphan`, `cost acknowledge`, `contacts add|remove`, any `--policy`. (`area approve` is the one agent path that creates a node; internal birth path.)
  - Not confined: `config get`, `migrate --check`.
- `delegate task <address> --task <slug>` (brief on stdin): `send --task` plus provenance (`Delegated by <by> (chain: ...)`, prompt record `kind: delegate`, `delegated by`). Refused delegation leaves no brief and no record.
- Prompt journal: each prompt sent through `send`, `up`, `relay`, `delegate task`, each area request and decision, and each ASK_SIBLING routed through `up`, is written before the backend call into `prompts/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md` of every node on its tree path. Answers are not journaled. `config set --prompt-journal off` writes nothing (default on). A copy that cannot be written is a stderr warning, never a failed command. Copies are public if the project repository is.
- `new` checks flag values before "already exists" and "parent does not exist" (stated in CHANGELOG).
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
10. The format gate lives in `dispatch()`, not `dispatchCommand()`, so the parity harness against the frozen baseline is unaffected. The baseline unknown-command message (`dev/test/unit/entry/baseline-entry.js`) mirrors the dispatcher's message; a new command word is added to the dispatcher, `COMMAND_FLAGS` and the baseline in one change.
11. `--json` is a bare switch after the address; a value before it is refused (exit 1).
12. Empty project (no passports, no config) is silent under the format gate.
13. The prompt journal does not bump the format; area requests do (format 4), because an older engine would misread their `pending_requests` kind.
14. Prompt copies are identical across the chain; the file name is per cell. Slugs come from message text, not the routing envelope. Copies are never overwritten.
15. Subtree scope is a segment-boundary prefix check, run before existence, so an out-of-subtree address cannot reveal whether it exists.
16. Reach is a guard rail checked in the dispatcher, not a sandbox.
17. `delegate task` reuses the `send --task` path with a provenance option; `delegate area` reuses `preflightBirth` (lib/lifecycle/birth/preflight.js) and `birthNode` (birth/impl.js) so `new`, the request and the approval refuse identically.
18. Area approval goes through the internal birth path, not the `new` command guard; a failed birth keeps the request; the decider's own session lock is never touched; a busy target is exit 7, never a wait.
19. Agent-engine system-prompt paragraph (`agent_engine=allow` only) names `delegate area`, `area approve|refuse` and `area list`; the default prompt stays byte-identical.
20. Format bump rule: bump only when an older engine would misread data already on disk (area requests: kind "area" in passports). A file kind an older engine ignores (the prompt journal) does not bump. Every bump has a migration step, stamp-only when nothing is rewritten.
21. No waiting in area requests: the request exits 5, a later command decides, the requester learns the outcome from its journal copies and `subtree`. No automatic wake.
22. The cost footer is information, not a warning: `printCostFooter` keeps the stderr text byte-identical and records the line as `cost_footer`; the schema number stays 1 (a field added, a misplaced item moved; stated in CHANGELOG).

## Open items (unknown or unverified)

1. Torn lock counts as not live for migrate; no test or decision covers it.
2. The `ask` prompt kind is never produced; ASK(parent)/ASK(child) remain stderr hints.
3. Copies in non-target cells reach the project repository only with those cells' next commit.
4. A call refused at admission leaves no prompt record for a send; a nested delegation refused by budget is untested.
5. Copy names encode `/` as `.`; whether an address segment may contain `.` is not verified.
6. Prompt slugs are ASCII only: Russian text gives `prompt`.
7. `subtree --knowledge` counts all prompt files with no limit; not measured.
8. `subtree` does not drain the settlement outbox.
9. Agent reach verified: serial suite (705 tests) green after the test-independence fix in `dev/test/e2e/lifecycle/area-rules.test.js`; live acceptance on real claude passed. Reach outside those scenarios is not separately verified.
10. `task done` on its own brief is refused for an agent by design.
11. `delegate area --json` exists; `area approve|refuse` have no `--json`. Whether the senior needs JSON for them is unknown.
12. Area test files live in `dev/test/e2e/lifecycle/` because `unit/lifecycle` is at its 7-entry limit.
13. Whether dev/docs/knowledge/coordination.md is fully accurate for #33, #34 and #53 was not re-checked beyond the cost_footer line.
14. Hints outside the area commands (`budget.js`, `birth/preflight.js`, `session.js`, `dispatch.js`, `runs-wait.js`) still print `node agent-tree.js ...`; not changed. The area hints use the `$AGENT_TREE_ENGINE` form; for a top-level request the owner's terminal has no such variable, so that hint is unverified for the owner.
15. Task #53 (coordination part) is in worktree `worktrees/cleanup-coordination` (`bugfix/cleanup-coordination`), uncommitted; merge status unknown.

## Worktrees and branches (state at this writing)

- `delegate task` (#33): merged, commit 89598a7. `delegate area` (#34): merged, commit d7ba8d1. Both promoted; the live tree is at format 4.
- `worktrees/cleanup-coordination` (`bugfix/cleanup-coordination`, task #53): uncommitted changes; removal is the parent's.
- `worktrees/engine-stable` (`dev/engine-stable`, frozen parity baseline): do not edit.
- Main checkout: branch `main`.
