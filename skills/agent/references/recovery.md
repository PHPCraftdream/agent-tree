# Lock recovery — suspected-orphan sessions and cells

When this applies: a call is refused as busy or `suspected-orphan` (exit 7), a `git-suspected-orphan` refusal appears, a lock looks stuck, or a new leader takes over from a previous one.

## Leader handoff and lost sessions

The entry is the same plain CLI from Claude Code, Codex, OpenCode and Rush (OpenCode has no backend here: it leads through the CLI only). All commands are model-free and repeat nothing.

```sh
node "<ENGINE>" recovery show <address> --cwd "<PROJECT>"                  # read only
node "<ENGINE>" recovery claim <address> [<brief>] --cwd "<PROJECT>"       # take control, prints a one-time token
node "<ENGINE>" task update <address> <brief> --next-step "..." --claim <token> --cwd "<PROJECT>"
node "<ENGINE>" recovery release <address> [<brief>] --claim <token> --cwd "<PROJECT>"
```

1. `show` first. Its file paths open from `--cwd`; those in the `session new --memory` message open from the cell. While it reports executors `active` or `unknown`, or local state other than `available`, do not repeat a launch or external action whose outcome is unknown.
2. `claim` without `<brief>` takes the area checkpoint. A held claim (exit 7, `claim_held`) moves only with `--take-over <epoch>`, after checking that the previous leader stopped. After that the former token confirms nothing.
3. Once claimed, a target stays fenced: `task update`, `task done` and `checkpoint save` need the current `--claim`, also after `release`.
4. Before a planned handoff: `checkpoint save`, then `release`.
5. A clean clone shows published memory only and says local state is unavailable. Saved text grants no permission.

The optional MCP server offers the same steps as `recovery_show`, `recovery_claim` (the token comes back once, in a text block) and `recovery_release`.

A claim guards against accidents in one working copy; it is not a security boundary and does not fence direct file edits or `knowledge save`. Contract: `dev/docs/knowledge/recovery.md` in the engine repository.

## Session-level `suspected-orphan`

A session lock may be flagged `suspected-orphan` when supervision or durable session identity became uncertain (for example an unconfirmed timeout kill); the engine then refuses to hand that session out again (every later call on it exits 7). These are distinct risks: a process orphan means the holder may still be running, while identity uncertainty means the passport may not contain the real backend session id. Confirming that a process is gone addresses only the first risk; it does NOT reconcile identity. For identity uncertainty, follow the recovery steps below before any `locks release <address> <session> --force`.

`tree`/`status` annotate in-flight calls (`[busy: send, started 3m ago]`, `[stale lock: ... safe to ignore]`). No amount of waiting clears a `suspected-orphan` flag. `locks list [address] [--json]` shows every lock with its status. `locks release <address> <session> --force` is a deliberate bypass of the engine's ownership checks: it deletes the lock and its reclaim/orphan sidecars only; it does not repair or reconcile the passport. Use it for a `suspected-orphan` only after the identity is reconciled where applicable AND the holder is confirmed gone and release is otherwise safe.

### When durable session identity is uncertain

A wake diagnostic can print the actual backend id and require: “reconcile the real id (${out.sessionId}) into the passport, then `locks release ${address} ${session} --force` once confirmed safe.” A compact diagnostic can print: “Confirm the real session id (${lastIdentity.sessionId}) before trusting this session again, then `locks release ${address} ${session} --force` once confirmed safe.” These are exact diagnostic excerpts; `${out.sessionId}`, `${lastIdentity.sessionId}`, `${address}`, and `${session}` are source interpolations that are replaced with actual values at runtime. Another wake diagnostic says: “Confirm the real session id (${out.sessionId}) before trusting this session again.” Preserve the actual id printed in the diagnostic and preserve the backend result/output before recovery.

1. Do not infer passport state from the degraded marker alone. Check `session list <address> --json` for the requested name in `session`; this reports the passport session name and metadata, not the backend/native session id. The marker can be ambiguous, including when identity was persisted but later git-commit bookkeeping failed; use the distinctions in `sessions-and-compact.md` and inspect the session list before considering any retry.
2. The implementation says “the paid session id is recoverable only from the journal and runs.jsonl.” Preserve those records as evidence too; they do not by themselves reconcile the passport.
3. The engine provides no concrete CLI or supported procedure here to reconcile a real id into the passport. Do not invent a command, hand-edit passport files, or attempt an automatic repair. If the identity cannot be safely reconciled, stop: do not release the lock and do not repeat the backend call.
4. Only after identity is reconciled and safety is established, confirm the lock holder process is gone, then run `locks release <address> <session> --force` once. Release only removes the lock and its sidecars; it does not fix passport identity. Do not repeat the call until identity is agreed and the safety checks pass.

Code evidence: `skills/agent-new/assets/lib/lifecycle/wake/core.js:245-269`, `skills/agent-new/assets/lib/lifecycle/session-lifecycle/sessions.js:201-245`, `skills/agent-new/assets/lib/lifecycle/session-lifecycle/compact.js:95-113`, `skills/agent-new/assets/lib/views/display/locks.js:138-198`.

## Lock liveness and what `runs` records

A stale lock is live state, overwritten by the next call on that session name; the durable record is the `UNKNOWN` row in `runs`. The exceptions that can need a human hand: a lock the engine cannot prove dead (`unknown` liveness), and a `suspected-orphan` lock — supervision or durable session identity became uncertain (for example an unconfirmed timeout kill), so it will never hand that session out again on its own (every call exits 7).

## Cell-level `git-suspected-orphan`

Every git operation inside a cell runs under a supervisor with a timeout. If the supervisor has to kill the git process tree and CANNOT confirm the kill, the killed hook/filter process may still be running and mutating the cell's files — so the engine durably flags the cell by writing `_meta/<address>/.git-suspected-orphan`. Before each actual wake/send, compact leg, or session-new backend call, the engine checks the CELL BEING INVOKED and refuses that call with exit 4 if marked. For `up` this is the parent and optional sibling, not the sender; for `relay` it is the peer, then the asker. Earlier successful legs may already have cost, so zero starts/nothing billed applies only to the refused leg, not the whole command. `locks list` shows a dedicated `git-suspected-orphan` row (in --json: session `.git-suspected-orphan`, call `git-suspected-orphan-marker`); `tree` and `status` annotate the address with the same verdict ("a process may still be mutating this cell's files").

There is deliberately no automatic staleness rule. Confirm the orphaned process is really gone (that confirmation is the whole point), then run `locks clear-git-orphan <address> --force` — it clears every active marker location and the cell is re-admitted on the next call; no hand-editing `_meta`, no hunting temp paths. The markers can live in TWO places: the in-project `_meta/<address>/.git-suspected-orphan`, and a fallback sidecar in the OS temp dir (used when the primary write itself failed; its filename is a hash of the resolved agents root + address). `locks list` shows every active location in the row's `paths` field, so you never clear a guessed path. If the primary write fails, the engine writes that fallback sidecar and warns on stderr; if BOTH writes fail it says so honestly and still treats the cell's git state as unsafe (and the failing command leaves the session lock flagged suspected-orphan so the NEXT process is blocked too — see below). The marker path is excluded from cell git tracking via the project `.gitignore` so it can't ride a commit into another checkout.

## Manual override

`locks list [address] [--json]` shows every lock with its liveness status (live / reclaimable / unknown / suspected-orphan, plus the cell-level `git-suspected-orphan` row). `locks release <address> <session> --force` deletes a stuck lock and its sidecars without a liveness or token check; for session identity uncertainty, it is not a repair and must wait until the real identity is reconciled and the holder is confirmed gone. See the session recovery steps above.
