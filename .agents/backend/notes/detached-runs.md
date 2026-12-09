# Detached runs (`send --detach`, `delegate task --detach`): protocol

Conclusion: a detached call is a second engine process. The starter does every read-only refusal and writes the descriptor; the child does admission (session lock, budget intent) and the backend call; the descriptor `_meta/runs/<run-id>.json` is the only hand-off. No command stops a run (no cancel yet, `runs cancel` is task #54).

## 1. Descriptor states and who writes them

1. `starting`: starter, before spawn (`pid` null), then `pid` = child pid. The child is booting.
2. `admitted`: child, from inside wake's message thunk. Session lock and budget intent are held by the child. `pid` = child pid.
3. `go`: starter, after it wrote the brief and the prompt-journal record. Carries `brief` and `dispatched`.
4. `abort`: starter, when writing the brief or prompt record throws. The child then refuses; the run ends `failed`.
5. `done` | `failed` | `refused`: child, terminal. Carries `result`, the `--json` document, `warnings`, `exit`, `error`, `ended_at`.
6. Refusal before admission: the child writes `refused`, the starter sees it, removes the descriptor and exits with the refusal's code. No run id is handed out, so `runs wait` on it exits 3.

Read-only refusals (`preflightSend`, `admitCallPolicy`, `refuseIfCellGitOrphanSuspected`) run in the starter before any write or spawn. The budget refusal is decided in the child, after spawn.

## 2. Timeouts

1. Starter waits 30 s for `starting` to change. None: exit 4 "Not confirmed", descriptor left behind. It may still start; it then reads as running or lost.
2. Child waits 60 s for `go` or `abort`. Neither, or the descriptor is gone: refuses with exit 1, nothing sent.
3. Test seam: `AT_DETACH_WAIT_MS` shortens both waits (code only; no test uses it yet).

## 3. The lost rule (`state/runs.js` `effectiveRunState`)

1. A terminal state (`done`, `failed`, `refused`) always wins.
2. Otherwise `running` while the pid is alive (`kill(pid, 0)`; EPERM counts as alive), `lost` when it is gone.
3. A reused pid reads `running`. That is the conservative direction.
4. `lost` = exit 4 with the message: no end record is not proof of failure, the call may have committed work. Nothing is resubmitted. Operator inspects with `runs <address>`, `log <address>`, `locks list`.

## 4. Exit codes for `runs wait` / `runs result`

- 0: done. Output printed (`--json`: the document).
- The call's own exit code: failed or refused run (`d.exit`).
- 1: usage, bad `--timeout` (whole seconds 1..600), out of reach for an agent (`refuseOutOfReach`), child refusal before admission, abort, or no `go`.
- 3: unknown run id (no descriptor).
- 4: lost. Also the starter's "not confirmed" and a failed spawn.
- 7: busy, transient (session busy, mutex busy, suspected-orphan session). Raised by the starter's preflight before spawn: nothing started, retry.
- 10: still running. From `runs wait` at its timeout, or `runs result` on a running run. Nothing stopped.

## 5. Why (reasons, from the code and the design)

1. The child reserves the budget: the intent token must be written by the process that owns it, and the child is the one that runs the call. Admission runs before the brief and prompt record are written, so a refusal reaches the caller before any write.
2. The internal `--run-detached` switch is guarded by the env marker `AGENT_TREE_DETACHED_RUN`, not by the caller. A legitimate child inherits `AGENT_TREE_CALLER` from an agent starter, so a caller check cannot tell the child from an agent typing the switch by hand. The marker, the descriptor state `starting` and the matching address are the checks. Guard rail, not a lock.
3. `_meta/runs/` stays a flat list (inferred from the code; no recorded decision): run ids are unique (`pid-epoch`), `runs wait|result` take only the id, and the descriptor carries `address` and `caller` for the reach check. A per-node directory would need the address before the run can be found. The per-node ledger stays in `<address>/runs.jsonl`.
4. No format bump: old engines never read `_meta/runs/`; an old `runs` shows a start without end as UNKNOWN.
