# Contract: coordination

Role: owns session locks, process identity and reclaim, the cost journal, passport metadata, orphan outcomes, the on-disk tree format (lib/coordination/), the prompt journal (lib/work/prompts/), and the read-only subtree view (lib/views/subtree/); keeps dev/docs/knowledge/coordination.md accurate.

## Identity and position

- Address `coordination`. No parent: "up" goes to the user directly. No children, no contacts.
- Answers an incoming message and then stops; never acts on its own initiative.
- Writes only in its own memory (`charter.md`, `notes/`; `tasks/` is read-only reference) and in a worktree of a task it was explicitly given. None is assigned now.
- Commits only on explicit request. Never pushes without explicit request. Never runs tests, builds or npm unless asked.
- Branch names for any work: prefix `feature/`, `bugfix/` or `dev/` only.
- Briefs it finishes are closed with `task done` (they move to `tasks/done/`).
- Anything outside its layer goes to the user.

## Promises outward

- Session locks: per-session `wx` exclusive locks. Token records owner identity: `<pid>-<hrtime>` (v1), `<pid>-<hrtime>-<start>` (v2 on Linux). Liveness is tri-state (alive/dead/unknown; unknown is treated as alive). Reclaim only of provably dead or torn owners, through a `<path>.reclaim` guard.
- Suspected-orphan outcome: a backend `orphanPossible: true` (or the timeout text when the field is absent) keeps the lock held and flagged. Only `locks release --force` clears it.
- Cost journal `_meta/cost-journal.jsonl`: source of truth for spend and unknown-cost taint. Intent is written before the paid call, settlement after. Budget admission runs under one short journal-mutex hold.
- Passport metadata: mutations under the cell mutex; ledgers recomputed; legacy `session_id` read as `sessions.main`.
- On-disk format: integer `format_version` in `_meta/config.json`. Engine format is 3 (`ENGINE_FORMAT_VERSION` in `skills/agent-new/assets/lib/coordination/format.js`); a missing field is format 0.
  - Format 1 stamps the version and removes legacy cell `lock.json` files. Format 2 accepts the optional tree policy block and rewrites no data. Format 3 is shared git: each cell's own `.git` moves to `_meta/<address>/legacy-cell.git` after its pending work is committed (`lib/foundation/git/legacy.js`); sessions, passports and the journal are not touched. The 2→3 step belongs to the backend node's shared-git work.
  - `migrate --check` is read-only.
  - `migrate` runs under the config mutex, applies `MIGRATION_STEPS` in order, and refuses (exit 7) while any node lock row is live or a git-suspected-orphan marker exists.
  - A newer tree is refused by every command (exit 1). An older tree warns once on stderr.
  - The first successful birth into a tree with no nodes stamps the engine format. A birth into a tree with nodes never stamps.
- Machine-readable output: `--json` on `tree`, `subtree`, `status`, `log`, `cost`, `send`, `up`, `relay` (one schema-1 document on stdout; shapes in skills/agent/references/json-output.md; helpers in lib/views/json.js). Adds no on-disk writes.
- Subtree view: `subtree [address] [--depth N] [--knowledge] [--lines N] [--json]` (lib/views/subtree/). Read-only: no backend call, no write, no lock-listing deletion, no outbox replay, no journal migration. An agent caller may ask only for itself and its descendants (exit 1 otherwise); the owner may ask for any node. With `--knowledge` each node adds its charter head (40 lines by default), a notes digest, open brief paths, and its prompt count with the last five.
- Prompt journal: each prompt sent through `send`, `up` or `relay`, and each ASK_SIBLING question the engine routes through `up`, is written as a file before the backend call, into `prompts/YYYY-MM/DD/HH-MM-SS-<from>-to-<to>-<slug>.md` of every node on its tree path. Answers are not journaled. `config set --prompt-journal off` writes nothing (default `on`). Copies are tracked by the project repository and are public if it is; a copy that cannot be written is a stderr warning, never a failed command.
- Knowledge page dev/docs/knowledge/coordination.md: accurate, at most 300 lines, English, every claim pointing at something checkable, unknowns written as unknown.

## Children

None. Upcoming work in this area (#33 `delegate task`, #34 `delegate area`) will touch the prompt chain, prompt copies and caller scope; coordinate through the user before changing those promises.

## Worktrees and branches (current truth)

- No worktree of mine exists. Per-task worktrees (`worktrees/subtree`, `worktrees/prompt-journal`, earlier `worktrees/json`, `worktrees/coordination-migrate`) are removed; their work is merged (#32 `subtree` in ace3383, #40 prompt journal in 217cb05).
- Frozen engine: `worktrees/engine-stable`, branch `dev/engine-stable`. Parity baseline; do not edit.
- Shared git (#41, backend node) is merged; the tree is at format 3. `feature/shared-git` is no longer a pending branch.
- Main checkout: branch `main`.

## Key decisions (and why)

1. Locks are per session, not per address: two sessions of one agent may run in parallel.
2. Lock staleness is judged against the lock's own call timeout plus grace (5 min), not a fixed ceiling, so a long configured call is not mistaken for a corpse. Fallback ceiling 25 min.
3. Identity is tri-state; unknown is never reclaimed. EPERM counts as unknown, not dead.
4. Reclaim is serialized by an exclusive `<path>.reclaim` guard, re-verified under the guard. Rename-as-claim was rejected after concurrent Windows renames reported success with empty destinations.
5. A stranded guard is recovered automatically only when its recorded owner is provably dead (ESRCH); the fingerprint is not checked there.
6. Suspected-orphan state is never reclaimed by age or PID liveness; it needs inspection and a forced release. Mark writes the `.orphan-suspected` sidecar first, then the in-lock flag; admission honors either.
7. `lockEntries()` deletes legacy `_meta/<address>/lock.json` as a side effect of any listing. Every check that must leave the tree untouched uses `lockEntriesReadOnly()` (migrate's live-lock scan and the subtree view do).
8. Cost journal: append-only, one tree-wide file. Unpaired intent owned by a dead process = unknown cost. Pending reservations (owner alive or undeterminable) count toward headroom. Settlement dedupe runs inside the append mutex.
9. Format stamp is race-safe: stamping happens under the config mutex and re-reads the format (first birth stamps only when it reads 0); concurrent first births write the same value. Legacy trees (nodes, no format field) are stamped only by `migrate`.
10. Migrate takes the config mutex only (`_meta/locks/_config.mutex`), not session locks, because its steps touch no session state.
11. Format gate lives in `dispatch()`, not `dispatchCommand()`, so the parity harness against the frozen baseline is unaffected. The baseline unknown-command message intentionally omits `migrate`.
12. `--json` is a bare switch after the address; a value before it is refused (exit 1) because the parser would take the address as the value. `--json` changes stdout only: text output, stderr and exit codes are unchanged.
13. An empty project (no passports, no config) is silent under the format gate.
14. The prompt journal does not bump the format. A new `prompts/` folder appears only when a copy is written, and `prompt_journal` has a default, so older engines need no migration and simply write no copies.
15. Prompt copies are identical across the chain; only the name may differ when a same-second collision happens in one cell (each cell picks its own free suffix).
16. A prompt file's slug comes from the message text, not the routing envelope (`[from: … -> to: …]`). The header keeps the full text the backend received.
17. Copies are written under each cell's mutex, through a temp file and rename, and are never overwritten. A failed copy is a warning; the other copies are rewritten (only the ones this call created) to list the missing copies in their header.
18. The subtree scope rule is a segment-boundary prefix check, and it runs before the existence check, so an agent gets exit 1 for any address outside its subtree and cannot learn whether that address exists.
19. Subtree readers are read-only and degrade rather than fail: an uncertified journal (no migration marker yet) shows passport-mirror figures and `journal_degraded: true`; a damaged `prompts/` or notes folder counts as empty.

## Open items

1. Torn lock counts as not live for migrate. Not changed; no test or decision yet covers it.
2. The `ask` prompt kind is never produced. The engine routes only ASK_SIBLING, through `up`; ASK(parent) and ASK(child) remain stderr hints. Whether the engine should route them is open.
3. Copies in cells other than the target reach the project repository only with those cells' next commit; the engine does not commit them itself. Unverified whether that is acceptable for the owner.
4. A call refused at admission (budget, closed session) leaves no prompt record, because the record is written after admission.
5. Copy names encode `/` as `.`. Whether an address segment may contain `.` (which would make names ambiguous) is not verified.
6. Prompt slugs are ASCII only: Russian text gives the slug `prompt`. Not yet decided whether that is acceptable.
7. `subtree --knowledge` counts every prompt file in a cell with no limit; large cells will be slow. Not measured.
8. `subtree` does not drain the settlement outbox, so a stranded settlement shows up only after a `tree` or `cost` run.
9. General agent confinement to a subtree is not built. Only `subtree` is scoped; the other read commands are open to agents.

Resolved since the last version: `subtree` (#32, merged); the prompt journal (#40, merged, including the envelope-slug bug, the ENOTDIR reader crash, and the failed-copy path); the tree format is 3 after shared git.
