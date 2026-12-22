```ktav agent-tree-metadata
format: 1
id: doc-80da9e8c-174c-461e-b82f-7e1b94d9a96a
key: detached-runs
owner: owner
kind: note
links: []
sources: [
    skills/agent-new/assets/lib/lifecycle/wake/detach.js
    skills/agent-new/assets/lib/lifecycle/wake/runs-wait.js
    skills/agent-new/assets/lib/lifecycle/wake/runs-cancel.js
    skills/agent-new/assets/lib/foundation/state/runs.js
]
superseded_by: null
verified: {
    at: 2026-12-22
    revision: git-f7cdfe7e005bb3fe470ca1c9a20624728ceff827
    by: owner
}
```
# Detached runs (`send --detach`, `delegate task --detach`): protocol

Conclusion: a detached call is a second engine process. The starter does every read-only refusal and writes the descriptor; the child does admission (session lock, budget intent) and the backend call; the descriptor `_meta/runs/<run-id>.json` is the only hand-off. `runs cancel <run-id>` stops a run (task #59, section 6): the one way to end a detached run before it finishes.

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
3. Test seam: `AT_DETACH_WAIT_MS` shortens both waits.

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
- 12: the run was stopped by `runs cancel` (`state` failed, `cancelled: true`). From `runs wait` or `runs result`; its message says the call did not finish and its cost is unknown until acknowledged.

## 5. Why (reasons, from the code and the design)

1. The child reserves the budget: the intent token must be written by the process that owns it, and the child is the one that runs the call. Admission runs before the brief and prompt record are written, so a refusal reaches the caller before any write.
2. The internal `--run-detached` switch is guarded by the env marker `AGENT_TREE_DETACHED_RUN`, not by the caller. A legitimate child inherits `AGENT_TREE_CALLER` from an agent starter, so a caller check cannot tell the child from an agent typing the switch by hand. The marker, the descriptor state `starting` and the matching address are the checks. Guard rail, not a lock.
3. `_meta/runs/` stays a flat list (inferred from the code; no recorded decision): run ids are unique (`pid-epoch`), `runs wait|result` take only the id, and the descriptor carries `address` and `caller` for the reach check. A per-node directory would need the address before the run can be found. The per-node ledger stays in `<address>/runs.jsonl`.
4. No format bump: old engines never read `_meta/runs/`; an old `runs` shows a start without end as UNKNOWN.

## 6. Cancel: `runs cancel <run-id> [--json]` (task #59)

Rights: the run's starter (`caller` in the descriptor) or the owner. Any other agent, including one above the run node, exits 1 before anything is written; such an agent may still read the run with `runs wait` or `runs result`. Order: usage (1), unknown id (3), rights (1), a finished run (11, nothing written), a run whose pid is not proven (4, nothing killed, nothing recorded), then the request and the kill.

1. The request is recorded first: `cancel_requested: {by, at}`, `by` being the agent or `owner`.
2. The kill is the supervisor's tree kill, by the run's own pids (`backends/shared/tree-kill.js`). Windows: `taskkill /PID <pid> /T /F` by an absolute path (never PATH, cwd or an image name), root re-checked. POSIX: SIGKILL to the process group, and to each descendant listed by `ps` before the first signal (the backend is its own group). Confirmed only when every listed pid answers no longer, polled up to 10 s; taskkill's exit status decides nothing.
3. Confirmed: if the run ended on its own meanwhile, its own record stands (11). Otherwise the descriptor becomes `failed`, exit 12, `cancelled: true`, with the message and `document`, the session lock the run holds (token pid = the run's pid) is released through the token-checked release, and the command exits 0.
4. Unconfirmed: the session lock the run holds is flagged suspected-orphan (the same mark a timed-out call leaves), nothing is released, the run stays `running`, and the command exits 9 and names what to inspect.

Proof of the pid: the starter records the child's start-time fingerprint at spawn (`pid_fingerprint`, Linux `/proc/<pid>/stat`; `null` where the platform has none). A pid is signalled only when it is alive and its fingerprint still matches. Windows has no dependency-free start time, so the check is liveness only: a reused pid there is the residual risk (decision for the owner, section 7).

Exit codes of `runs cancel`: 0 stopped and confirmed; 9 not confirmed (flagged, nothing released); 11 already finished (nothing done, final state shown); 4 lost (no live pid proven, nothing killed, no request recorded); 3 unknown run id; 1 usage, or refused (rights). `--json`: one schema-1 document `{run_id, address, session, outcome, state, exit, cancel_requested}` with `outcome` one of `stopped`, `not_confirmed`, `already_finished`, `lost`; the process exit code is `exit`.

A cancelled run, read by `runs wait` or `runs result`: exit 12, message `Cancelled: run <id> on "<address>" was stopped by runs cancel (requested by <who> at <time>). The call did not finish...`. With `--json` it prints the run's document `{outcome: "cancelled", state: "failed", exit: 12, cancel_requested, error}`.

Cost of a cancelled paid call: no settlement is written by the child (it died), so the budget intent it reserved stays unpaired. The journal reads an unpaired intent whose owner pid is gone as abandoned: unknown cost, which taints the scope (budgeted calls are refused with exit 2 until `cost acknowledge`) and shows in `cost unresolved`. No new cost state. A run stopped before its `go` (the child still waiting for the brief) books the same unknown cost, though no backend call was sent: see section 7.

Lock and git: the child never reaches its own cleanup, so the cancel releases its session lock itself, after the confirmed kill, instead of waiting for stale reclaim. A cell mutex or git index lock the child held is left to the normal dead-owner reclaim and the git runner's soft skip.


## 7. Owner decisions and open points (cancel)

Decided in #63:
1. Windows pid reuse: accepted, as the lock layer accepts it on Windows. `runs cancel` signals a reused pid there only if the run's pid is alive; no `tasklist` check. The window is the run's own lifetime. Residual risk, stated here and in backend.md.
2. Ledger end record: done. A stopped run gets one end line in `<address>/runs.jsonl`, outcome `cancelled`, no `cost_usd`, written by the cancel before it releases the lock. Written only when the start line exists and no end line does, so a child that wrote its own end first is not written twice.
3. Cancel before `go`: rule kept as written. The run id is handed out only after `go`, so the window is tiny; a reserved budget intent of a run killed there stays unknown cost.
4. Agent prompt: done. `ENGINE_CALL_PARAGRAPH` names `runs cancel` in one sentence (exit codes 0, 9, 11, 4). It changes the prompt text for every backend under `agent_engine=allow`; CHANGELOG says so.

Open:
5. Duplicated taskkill resolution. `worker-src.js` keeps its own copy (it runs as eval'd source and cannot import `tree-kill.js`). Option: pass the resolved path in `workerData`, which changes the round-18 test seam. Recommendation: leave the copy, and keep both in step.
