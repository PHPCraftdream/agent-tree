# Safe events for harnesses (`events`)

Issue #41. `events` is a local-only, cold-read paging command over a
tree-local journal of **safe** events: area/knowledge-handoff lifecycle,
task assignment, and run start/end. It exists so a harness can follow what a
tree did without reading private `_meta` data, without running any daemon or
model, and without waking any node.

Call form (see [integration.md](integration.md) for the general CLI contract):

```sh
node "<ENGINE>" events [<address>] [--limit N] [--cursor C] --cwd "<PROJECT>"
node "<ENGINE>" events [<address>] [--limit N] [--cursor C] --output-format json-v2 --cwd "<PROJECT>"
```

- No address: the whole tree for the owner; the caller's own subtree for an agent.
- `--limit`: page size, validated `1..100` (default `50`). The same limit
  applies in text mode — neither output mode is an unbounded dump.
- `--cursor`: the opaque `next_cursor` a previous page returned.
- Reach: `events <address>` follows the read rule (`refuseOutsideSubtree`).
  Reach guards are guardrails against accidents, **not a security boundary**
  — the same statement integration.md makes for every command.

## The journal

`_meta/events.jsonl`, append-only JSON lines, written best-effort by the
engine at these points:

| Kind | When | Fields (allowlist) |
| --- | --- | --- |
| `area_request` | `delegate area` recorded a request | `requester`, `address`, `status: "pending"` |
| `area_decision` | `area approve` / `area refuse` | `requester`, `address`, `decision` (`approved`/`refused`) |
| `area_handoff` | a handoff operation is first published, after each newly durable phase, and at receipt | `operation_id`, `sender`, `recipient`, `status` (bounded phase/decision word) |
| `task_assigned` | a brief was successfully written/read for dispatch | `from`, `to`, `brief`, `status: "assigned"` |
| `run_started` | a backend call started (mirrors `runs.jsonl`) | `agent`, `run`, `call`, `status: "started"` |
| `run_ended` | a backend call ended | `agent`, `run`, `outcome`, `cost_usd` (present only when the cost was KNOWN — `costAvailable: false` or an absent `costUsd` omits the field entirely; a known zero stays `0`, never a guess) |

Every row carries at most 7 fields; status/decision/outcome values come from bounded
vocabularies, never freeform text. The request's `role` and `reason`, the handoff plan's
topic/boundaries/notes, and the receipt's rejection reason are deliberately not represented.

The journal never contains prompt text, dialog or reason prose, role text,
backend session ids, pids, backend options, or raw internal error text (the
`runs.jsonl` end line's `error` field is deliberately not mirrored). Fields
are validated per type at write and re-validated per row at read; a row that
fails validation, misses its kind's required address/result evidence, or
carries more than 7 fields is dropped, never partially exposed. The existing
area prompt journal and `dialog.md` are never read by `events`.

## Guarantees — and their explicit boundaries

- **Local-only.** `events` reads two files (`events.jsonl`, `events-key.json`)
  and never imports a backend, spawns a process, or wakes a node.
- **No substituted links, no name squatting.** Neither the journal nor the
  key is ever read or written THROUGH a symlink or other non-regular file:
  every access brackets `lstat -> open -> fstat` (plus `O_NOFOLLOW` where the
  platform offers it), and the whole service path — AGENTS_ROOT and every
  `_meta` ancestor included — is verified to consist of real directories. A
  journal/key name occupied by a directory or a link (e.g. a
  legacy root node of that name) is never followed: the best-effort append
  silently drops the event and the cold read refuses with exit 2 instead of
  diagnosing through the link. New root creation and profile restore refuse
  the names `events.jsonl` / `events-key.json` and their Windows aliases
  (case folding, trailing dot/space); legacy POSIX cells already named that
  way stay readable (the READ address rules are unchanged).
- **Cursor.** `next_cursor` is opaque: base64url payload + HMAC-SHA256
  signature, keyed by a random key persisted at `_meta/events-key.json`
  (created exclusively on first use — concurrent first users resolve to one
  published key, so no cursor is invalidated; do not copy it between trees).
  The payload binds tree id, authorized scope, `--limit`, line offset AND a
  signed digest of the journal prefix through that offset: a same-size rewrite
  or truncation before the offset is refused diagnostically, while appends
  strictly after the offset keep the cursor valid. A cursor from another tree,
  a forged or tampered cursor, a cursor for a different scope (substitution),
  a different query, an unsupported version, an offset past the journal, or a
  changed prefix is refused (exit 2). Authorization always comes from the
  caller resolution — never from the cursor.
- **Repeatability.** Rows are identified by durable ids
  (`evt-<line>-<hmac8>`); replaying the same cursor yields the same rows,
  including across process restarts, because the journal is append-only and
  the key is persisted.
- **Paging.** A page returns the first `limit` in-scope rows at or after the
  cursor; `next_cursor` points just past the last returned row. Writes that
  land after a page's cutoff appear on a later page; the cursor never skips
  over rows the scope can see. `has_more` reports whether any further
  in-scope row exists. Appends and the reader's line snapshot share one short
  tree-local mutex, so a concurrent write is never half-counted. Lock
  contention is retried a small bounded number of times (3 attempts) — and
  only at the lock-acquisition level, so a performed write is never re-run.
  On exhaustion an append stays best-effort (the event is dropped silently)
  while the reader refuses with exit 7 rather than answering from an
  inconsistent snapshot. After a crash leaves an unterminated tail line, the
  next append starts on a fresh line and readers skip the bad tail instead of
  fusing later records.
- **Not a security boundary.** An agent (or anyone with filesystem access)
  can read `_meta/events.jsonl` directly; scope confinement is enforced at
  the CLI layer only. Do not treat `events` as access control.
- **Capture is best-effort, at-most-once.** An append failure is swallowed:
  the command that produced the event still succeeds, the operation is never
  rerun to recover the journal line, and a lost line reads as "not recorded".
  A crash can also leave a torn final line, which readers skip. Do not build
  exactly-once accounting on this journal — `runs.jsonl`, passports and the
  cost journal remain the ledgers of record.
- **Failure diagnostics (opt-in test seam).** The product append stays
  silent: best-effort drops print nothing. The concurrent-first-use contract
  test enables the test-only seam `setEventsAppendDiagnosticsForTests` in its
  worker; only then does a valid event whose journal attempt fails (mutex
  exhaustion, a refusal inside the journal body, or an I/O/lock error) write
  ONE marked diagnostics line to stderr: `[agent-tree] events-append-flake
  {json}` carrying the closed `stage` (`mutex`, `journal-root` …
  `journal-close`), `outcome` (`error`/`refused`/`exhausted`), the 1-based
  mutex `attempt`, `body_entered`, measured `wait_ms`/`elapsed_ms`, an error
  `code` from a closed allowlist (any other code is reported as `null`), the
  event `kind`, the validated `run` id when present, and `platform`/`node`/
  `pid` worker context. It carries no paths, keys, error prose or unvalidated
  field text; a successful append and a caller-contract drop (unknown kind or
  invalid/missing/hostile fields) print nothing.
- **Retention.** Nothing rotates or compacts `events.jsonl`; it grows with
  tree activity and is ignored by git like the rest of `_meta/`. Deleting it
  (or `events-key.json`) loses history; deleting the key also invalidates
  every outstanding cursor (fail-closed, by design).
- **Ordering.** Rows are ordered by journal position, which follows real-time
  capture order on one machine; clocks are not compared and no cross-tree or
  cross-clock ordering is promised.

## The schema-2 result

With `--output-format json-v2` the page is the envelope's `result`
(see [json-output.md](json-output.md)); every field passes the projection
allowlist again:

```json
{
  "schema": 2,
  "command": "events",
  "outcome": "success",
  "result": {
    "scope": "backend/db",
    "count": 2,
    "has_more": true,
    "next_cursor": "eyJ2IjoxLC...__.a1b2c3d4",
    "events": [
      { "id": "evt-3-1f2e3d4c", "kind": "run_started", "t": "2026-12-16T10:00:00.000Z",
        "agent": "backend/db", "run": "1234-1765879200000", "call": "send", "status": "started" }
    ]
  }
}
```

`next_cursor` is always present: the opaque cursor string when a page returned
rows, explicitly `null` at end-of-page or on an empty read. Feed it back as the
call's `--cursor`. It also carries a signed digest of the journal prefix
through its offset, so a rewrite or truncation before the offset is refused
while later appends stay valid. The same page request is safe to repeat
(idempotent read); only the engine's other commands write the journal — no
`events` flag triggers any other command's work, so nothing paid can be
retried by paging.
