# Sessions, compact, and backends

When this applies: scripting around session creation, changing a session's backend options, or picking a backend.

## Sessions are named, permanent, and never auto-created

- A session must exist before you can `send` to it by name. A direct `send` or `compact --session <name>` with a missing requested session exits 8; an absent address exits 3 ("agent" itself not found). `relay` validates the asker's session before calling the peer; `up` uses the requested parent session (root `up` only outputs and makes no backend call). No backend call is made for a missing-session admission, but earlier legs of a multileg command may already have run. The engine never auto-creates a session on first use. `session new` is the only way, and it is NOT idempotent: it refuses to recreate an existing name, because session identities are permanent (even closed ones keep their name and history).

- If `session new <address> <name>` prints `[session new: DEGRADED — identity NOT recorded, backend call already paid, see warning above]` and exits 9, do not infer from that marker alone that the name is absent. There are two paths:
  - If the passport identity write failed, the name is absent. After fixing the cause, retrying can be admitted under ordinary admission conditions, but it makes a new paid backend call.
  - If the passport identity was written but the separate cell git commit bookkeeping failed, the name exists even though the same marker says `identity NOT recorded`. Retrying `session new` is refused with “already exists” (exit 1), without another backend call. This misleading diagnostic is a product defect; document the observed state, do not treat the marker as proof or change the engine here.

- First run `session list <address> --json` and check whether the requested name appears in its `session` field before deciding whether to retry. This JSON lists passport session names and metadata, not the backend/native session id. The session-new bookkeeping paths are in `skills/agent-new/assets/lib/lifecycle/session-lifecycle/sessions.js:201-245`; JSON fields are built in `skills/agent-new/assets/lib/views/display/session.js:38-80`.

## compact is the one place `--backend-opt` can change

It's also the one place a session's `--backend-opt` can change: `compact <address> [--session <name>] --backend-opt key=value` validates the new options up front (before either call is billed) and applies them to the reborn instance only after rebirth succeeds. Persistent options are written with the successful rebirth bookkeeping; if that write fails, the engine warns and the old options remain in place. There's no bare "edit a live session" command; options such as timeout can be changed via `compact <address> [--session <name>] --backend-opt timeout=...`, not mutated mid-flight.

## Backends are per-session

- Backends are per-session: `--backend <name>` on `/agent-new` and `session new` (default `claude`, the only one shipped), plus repeatable `--backend-opt key=value` — validated at creation, so a typo'd key is refused before anything is billed. `claude` takes one option, `timeout` (`90m`, `45s`, `2h`; a bare number means minutes). The backend is fixed for that session; to switch backends, create a new session name. Backend options, including timeout, can be changed for an existing session with `compact <address> [--session <name>] --backend-opt key=value`. Adding a backend is dropping `<name>.js` into `assets/backends/` per its README — the engine discovers the file, so the addition survives skill updates (the engine and `claude.js` are overwritten on reinstall; an unmanaged file isn't). A module that fails to load or exports no `call()` is reported only when requested.
