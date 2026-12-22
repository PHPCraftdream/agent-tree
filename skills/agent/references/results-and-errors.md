# Waiting, results and errors

- Run long backend operations with the host's background option
  (`run_in_background: true` when offered), not a shell `&`. If the host yields
  a process/session/task handle, retain it and attach its completion wait.
  Keep the workflow active until completion is handled; use event-driven waits,
  not repeated status/process-list polling. Resume the same handle after a chat
  interruption unless the user cancelled the work.
- Read stdout, stderr and the exit code. Preserve the actual answer and identify
  its node/session. A zero exit code can still carry `PARTIAL` or bookkeeping
  warnings; report them and verify the requested work before accepting it.
- With `--json` (after the address) the commands print one document with the
  same facts as data: exit, answer, cost, asks, partial and warnings. The list
  commands (`locks`, `contacts`, `task`, `session`, `runs`, `cost unresolved`)
  print one document too, with their rows under one plural key. See [json-output.md](json-output.md).
- Under `send`, `ASK(name)` or `ASK_SIBLING(name)` only prints a suggested next
  command. Under `up`, one valid `ASK_SIBLING(name)` can automatically consult a
  sibling and feed its answer back. Under `relay`, a name matching both a child
  and a contact is refused. Peer consultation targets the peer's `main` session;
  `--session` selects the caller/parent session.
- If a consultation is partial, keep the already-paid answer. Repeating the
  same `up`/`relay` calls the peer again; it does not deliver the saved answer. See [partial-results.md](partial-results.md).
- Detached calls (`send --detach`, `delegate task --detach`) keep running after the
  command returns, so a long call does not die with the shell tool's timeout. The
  command prints `run <id> started on <address>` (with `--json`: `run_id`, `status`
  `"started"`). Collect it with `runs wait <id>` (repeat while it exits 10) or
  `runs result <id>`. The run is one `runs <address>` line like any other call. Refusals
  (unknown or busy target, budget, policy) come back at once, before anything is written.
  `runs cancel <id>` stops it (its starter or the owner; exit codes in the command table). A stopped call's cost is unknown until acknowledged.
- After uncertain completion, inspect `runs`, `log`, `status` and `locks list`
  before resubmitting. `UNKNOWN` means no terminal record, not proof of failure.
  A failed birth may have runs and cost records without a visible node in `tree`.

## Exit codes

| Exit | Interpretation and next action |
| --- | --- |
| `1` | Usage, conflict or other error: read stderr and correct the stated cause. A tree newer than the engine also exits `1` on every command: upgrade the engine, do not work around it. |
| `2` | Limit/budget refusal or task conflict: resolve it without speculative retries. |
| `3` | Requested agent not found: check the project and address. |
| `4` | Backend failure: files may have changed; inspect the recorded outcome. For `runs wait` / `runs result`: the run is `lost` (its process is gone with no end record). Absence of a terminal record is not proof of failure: inspect `runs`, `log` and `locks list` before resubmitting; nothing is resubmitted automatically. |
| `5` | Limit or area request recorded and pending; relay it for a decision. The decision comes later, through a later command; nothing waits. |
| `6` | Retired node or closed session; do not silently recreate it. |
| `7` | Busy mutex/session or suspected orphan; inspect locks and wait for the known owner. |
| `8` | Session not found: inspect `session list`; create one only if requested. |
| `9` | Paid work completed with degraded bookkeeping: keep its answer and reconcile state. |
| `10` | Only from `runs wait` and `runs result`: the detached run is still running. Nothing was stopped; wait again later. |

Do not equate a timeout with proof that all descendants stopped. The current
Claude adapter can leave process termination uncertain. Do not blindly repeat
the call or force-release its lock. Administrative recovery, after the relevant
owner is confirmed gone and the action is authorized, uses
`locks release <address> <session-or-mutex> --force` or
`locks clear-git-orphan <address> --force`; read the specific diagnostic first. Details: [recovery.md](recovery.md).

Unknown cost is not zero: totals are a lower bound and a capped scope can refuse
further calls. Reconcile only with evidence using
`cost acknowledge <id> --cost <amount>` or explicitly accepted uncertainty via
`cost acknowledge <id> --unknown-accepted`. A failed call with a reported price
can still be counted. Never invent a price to unblock a budget. Details: [cost-and-limits.md](cost-and-limits.md).

Backend choice is fixed per session. A new named session can choose another
backend; `compact --backend-opt` can change options for the reborn session. See [sessions-and-compact.md](sessions-and-compact.md).
Do not edit live passports or locks by hand. Use the engine's inspection and
mutation commands. Node cells are Git-backed working directories, not a hard
OS sandbox: backend shell access is not confined by the directory layout.
