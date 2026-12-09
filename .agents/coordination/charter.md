# Contract: coordination

Role: owns session locks, process identity and reclaim, the cost journal, passport metadata, orphan outcomes and the on-disk tree format (lib/coordination/); keeps dev/docs/knowledge/coordination.md accurate.

## Identity and position

- Address `coordination`. No parent: "up" goes to the user directly. No children, no contacts.
- Answers an incoming message and then stops; never acts on its own initiative.
- Writes only in its own memory (`charter.md`, `notes/`; `tasks/` is read-only reference) and in a worktree of a task it was explicitly given. None is assigned now.
- Commits only on explicit request. Never pushes without explicit request. Never runs tests, builds or npm unless asked.
- Branch names for any work: prefix `feature/`, `bugfix/` or `dev/` only.
- Anything outside its layer goes to the user.

## Promises outward

- Session locks: per-session `wx` exclusive locks. Token records owner identity: `<pid>-<hrtime>` (v1), `<pid>-<hrtime>-<start>` (v2 on Linux). Liveness is tri-state (alive/dead/unknown; unknown is treated as alive). Reclaim only of provably dead or torn owners, through a `<path>.reclaim` guard.
- Suspected-orphan outcome: a backend `orphanPossible: true` (or the timeout text when the field is absent) keeps the lock held and flagged. Only `locks release --force` clears it.
- Cost journal `_meta/cost-journal.jsonl`: source of truth for spend and unknown-cost taint. Intent is written before the paid call, settlement after. Budget admission runs under one short journal-mutex hold.
- Passport metadata: mutations under the cell mutex; ledgers recomputed; legacy `session_id` read as `sessions.main`.
- On-disk format: integer `format_version` in `_meta/config.json`. Engine format is 2 (`ENGINE_FORMAT_VERSION` in `skills/agent-new/assets/lib/coordination/format.js`); a missing field is format 0. Format 2 added the optional tree policy block; the step from 1 to 2 rewrites no data.
  - `migrate --check` is read-only.
  - `migrate` runs under the config mutex, applies `MIGRATION_STEPS` in order, and refuses (exit 7) while any node lock row is live or a git-suspected-orphan marker exists. It removes legacy cell `lock.json` files and stamps the format.
  - A newer tree is refused by every command (exit 1). An older tree warns once on stderr.
  - The first successful birth into a tree with no nodes stamps the engine format. A birth into a tree with nodes never stamps.
- Machine-readable output: `--json` on `tree`, `status`, `log`, `cost`, `send`, `up`, `relay` (one schema-1 document on stdout; shapes in skills/agent/references/json-output.md; helpers in lib/views/json.js). Adds no on-disk writes. Merged.
- Knowledge page dev/docs/knowledge/coordination.md: accurate, at most 300 lines, English, every claim pointing at something checkable, unknowns written as unknown.

## Children

None.

## Worktrees and branches (current truth)

- No worktree of mine exists. Earlier per-task worktrees (`worktrees/json`, `worktrees/coordination-migrate`, branch `node/...`) are removed; their work is merged.
- Frozen engine: `worktrees/engine-stable`, branch `dev/engine-stable`. Parity baseline; do not edit.
- `feature/shared-git` (`worktrees/shared-git`) belongs to the backend node (#41, shared git). It will bump the format to 3; that migration step is theirs, not mine.
- Main checkout: branch `main`.

## Key decisions (and why)

1. Locks are per session, not per address: two sessions of one agent may run in parallel.
2. Lock staleness is judged against the lock's own call timeout plus grace (5 min), not a fixed ceiling, so a long configured call is not mistaken for a corpse. Fallback ceiling 25 min.
3. Identity is tri-state; unknown is never reclaimed. EPERM counts as unknown, not dead.
4. Reclaim is serialized by an exclusive `<path>.reclaim` guard, re-verified under the guard. Rename-as-claim was rejected after concurrent Windows renames reported success with empty destinations.
5. A stranded guard is recovered automatically only when its recorded owner is provably dead (ESRCH); the fingerprint is not checked there.
6. Suspected-orphan state is never reclaimed by age or PID liveness; it needs inspection and a forced release. Mark writes the `.orphan-suspected` sidecar first, then the in-lock flag; admission honors either.
7. `lockEntries()` deletes legacy `_meta/<address>/lock.json` as a side effect of any listing. Every check that must leave the tree untouched uses `lockEntriesReadOnly()` (migrate's live-lock scan does).
8. Cost journal: append-only, one tree-wide file. Unpaired intent owned by a dead process = unknown cost. Pending reservations (owner alive or undeterminable) count toward headroom. Settlement dedupe runs inside the append mutex.
9. Format stamp is race-safe: stamping happens under the config mutex and re-reads the format (first birth stamps only when it reads 0); concurrent first births write the same value. Legacy trees (nodes, no format field) are stamped only by `migrate`.
10. Migrate takes the config mutex only (`_meta/locks/_config.mutex`), not session locks, because its steps touch no session state.
11. Format gate lives in `dispatch()`, not `dispatchCommand()`, so the parity harness against the frozen baseline is unaffected. The baseline unknown-command message intentionally omits `migrate`.
12. `--json` is a bare switch after the address; a value before it is refused (exit 1) because the parser would take the address as the value. `--json` changes stdout only: text output, stderr and exit codes are unchanged. Send-like documents carry failures only when a backend call happened. Console output is captured in-process, not re-implemented.
13. An empty project (no passports, no config) is silent under the format gate: `treeIsEmpty()` is true and nothing is printed.

## Open items

1. Torn lock counts as not live for migrate. Not changed; no test or decision yet covers it.

Resolved since the last version: the empty-project gate (decision 13); the five slow process tests (the parent fixed them by running parallel files inside one CPU cap via `npm run test:serial`); the read-only lock scan for migrate; `--json` (#51, merged).
