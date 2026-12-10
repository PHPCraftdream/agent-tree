# Process tests

These tests start the real engine as child processes in temporary sandboxes,
against a stub backend, with real Git and a real filesystem. They cover what
injected-dependency unit tests cannot: killing and confirming the death of a
process tree, suspected-orphan locks, lock races and reclaim, cost and settlement
accounting, and post-call bookkeeping.

| Folder | Covers |
| --- | --- |
| `kill-tree/` | tree kill and its confirmation, taskkill resolution, git orphan markers |
| `locks/` | session locks, pin tokens, admission, retire races |
| `accounting/` | cost display, settlement, liveness cost, the cleanup helper itself |
| `cost/` | cost and budget scenarios |
| `postcall/` | post-call bookkeeping, compact, relay partial results |
| `misc/` | backend import scope, cheap token, `.gitignore` handling, fresh session ids, detached calls (`--detach`, `runs wait`, lost runs) |

Run one file with `node --test <file>`; on Windows use the capped wrapper
sequentially as `capc 10 node --test <file>` (never run these files in parallel).
They are slow: compact includes two identity deadlines plus a history-retry case
(~100 seconds), and a whole-file run can take ~200 seconds. Some cases are
Windows-only and skip elsewhere because the behavior depends on `cmd.exe` and
`taskkill`.

## Safety

Fixtures signal only processes they started themselves, through
`dev/test/helpers/process-cleanup.js`: never by image name, and never again by a
PID whose death was already confirmed (Windows reuses PIDs quickly). Long-lived
helper processes live much longer than the test so they cannot exit by
themselves before the assertion that they are still alive.

## Origin

Ported from the tests of the project's former home, which were recovered from
session transcripts. 27 files with 78 cases come from 26 recovered originals
(`cost` is split in two). Four recovered files held no complete case and were not
ported; `cost` and `up-sibling-refusal` are partial. 19 further originals were
not recoverable and were not recreated. Behaviors with no real-process test
because of that: executable path resolution, git-orphan admission, birth/retire
race, the general lifecycle, tasks and validation, cost-unresolved, a degraded
`session new`, malformed orphan locks and malformed backend returns, mixed
migration, mutex deadline and guard visibility, orphan busy label and orphaned
sidecar, outbox drain and bounded replay, and the uncapped-intent refusal.

## Open findings

The three findings originally marked `todo` have been adjudicated. None remains
open in these process-test files; the results below are intentional differences
from the recovered expectations, not evidence of current engine regressions.
Path notation below is repository-relative. For brevity, `lib/` means
`skills/agent-new/assets/lib/`; historical references use
`bd7721f:<repository-relative-path>:<line>`.

1. **Decision (в): obsolete v3 expectation — no v3 implementation.** The
   recovered test expected fresh locks to use a `pid-hrtime-pin` token and a
   `.pin` sidecar. The code at
   `bd7721f:skills/agent-new/assets/lib/locks-core.js:78-143` is the v1/v2
   implementation; current `lib/coordination/locks-core/process.js:85-120,145-150`
   documents and writes only native process-identity tokens. Windows and other
   unsupported platforms use v1 (`pid-hrtime`); Linux uses v2, adding the
   numeric `/proc/<pid>/stat` field-22 start-time fingerprint. Neither is a
   `-pin` token, and neither creates a pin sidecar. This is not a refactor
   regression or a v3 implementation skipped only on Windows: there is no v3
   pin implementation on any platform. The rewritten fresh-lock case in
   `dev/test/process/locks/runtime.pin-lock.test.js:112-141` checks the exact
   engine-child PID, the actual Linux `/proc` suffix when applicable, the
   no-sidecar condition during acquisition, and cleanup on release.

2. **Decision (в): obsolete v3 expectation plus platform policy—not pin-holder state.** The old expectation that a live PID with a
   legacy `-pin` suffix and no pin holder is `reclaimable` does not hold on
   platforms that cannot compare a start fingerprint. Historical
   `bd7721f:skills/agent-new/assets/lib/locks-core.js:158-187` and current
   `lib/coordination/locks-core/process.js:165-194` implement tri-state
   liveness: a non-Linux live PID with an uncheckable fingerprint is `unknown`,
   which is treated as live for safety. Current display/admission paths are
   `lib/views/locks-display/core.js:77-94` and
   `lib/coordination/locks-core/session.js:70-81`. The rewritten non-Linux
   cases verify `locks list` reports `unknown`, a send refuses with busy/exit 7,
   the lock bytes remain unchanged, and the backend receives no paid call. The
   Linux case is explicitly excluded from that expectation because Linux can
   compare the recorded suffix with the actual process start fingerprint and
   may classify a mismatch differently. Plain v1 live-PID locks remain busy;
   a provably dead PID remains reclaimable on every platform. The fake pin-holder
   scenario was replaced with an ordinary live PID that is busy, then killed,
   then reclaimed; it no longer implies the pin token is enforced. The
   `AT_PIN_NOT_ENFORCED` downgrade and its related verifier-hook test were
   removed: the hook is absent from current and historical engine code, and
   those checks could pass vacuously without any v3 implementation.
   See `dev/test/process/locks/runtime.pin-lock.test.js:61-110,143-208`.

3. **Decision (б): deliberate pre-refactor change — degraded is the safe
   result.** The old exit-0 assertion predates the identity-safety behavior in
   `bd7721f:skills/agent-new/assets/lib/session-lifecycle.js:694-739` (especially
   720-739). Historical wake behavior is at
   `bd7721f:skills/agent-new/assets/lib/wake.js:515-544`; current wake reports
   whether identity was persisted at `lib/lifecycle/wake/core.js:255-268`, and
   current compact handling at `lib/lifecycle/session-lifecycle/compact.js:95-114`
   keeps the lock suspected-orphan and exits 9 when the rebirth identity did
   not land. A successful retry of the history archive does not repair the
   missing new identity: the old ID remains current in the passport while the
   paid rebirth has a distinct ID. The updated case asserts the paid result and
   stdout, exactly the old ID archived while still current, the distinct
   rebirth ID, the orphan-marked lock, and a subsequent send refused with exit 7
   and no additional paid call (`dev/test/process/postcall/postcall-birth-session-compact.test.js:225-297`).
   This is the same durable-identity-loss safety principle as current
   `lib/lifecycle/session-lifecycle/sessions.js:201-232` and historical
   `bd7721f:skills/agent-new/assets/lib/session-lifecycle.js:459-475` for
   `session new`; compact's recovery differs because the stale session lock
   must remain held as suspected-orphan. The plan's successful compact flow at
   `dev/docs/design/plan-agent-tree.md:349-367` and its PowerShell/`ps` v2
   description at `:1399-1410` predate the dependency-free implementation and
   are not normative evidence that exit 0 is appropriate after identity loss.

## Limits of the checks

`misc/wake-fresh-id.test.js` can pass when the process reads its snapshot after
the session id was already rewritten, which matters on a slow or CPU-capped
machine; that unrelated limitation is unchanged. Linux-specific fingerprint
comparison is covered by the assertions in the rewritten pin-lock tests; no
Linux runtime was run.

## Reported runtime evidence

All reported Windows runs used the same `capc 10` wrapper. Final runs were
independently orchestrator-run, sequentially (never in parallel). Paths below
are repository-relative; prefix them with `dev/test/process/`.

- Baseline `locks/runtime.pin-lock.test.js`: P4 F0 S0 T2, 19553.1131 ms;
  observed fresh token was plain v1 and `locks list` reported `unknown`.
- Baseline `postcall/postcall-birth-session-compact.test.js`: P2 F0 S0 T1,
  201111.9763 ms, actual exit 9. It did not execute assertions after
  `fin.status`; observed stderr was limited to two passport timeouts, a history
  first-retry warning, and `DEGRADED`. This baseline does not establish archive
  state or an on-disk orphan lock.
- Final pin command:
  `capc 10 node --test dev/test/process/locks/runtime.pin-lock.test.js` —
  P4 F0 S0 T0, cancelled 0, 17298.7014 ms, exit 0.
- Final compact command:
  `capc 10 node --test dev/test/process/postcall/postcall-birth-session-compact.test.js` —
  P3 F0 S0 T0, cancelled 0, 203872.6445 ms, exit 0. The compact file ran
  exactly twice total (baseline and final), both with the same wrapper. Final
  assertions were reached: the archive left the old ID current, and a later
  send was refused because of the suspected-orphan lock.

Observed `npm run check:structure`: exit 0, `Structure OK: <=500 lines per
code file, <=7 entries per directory`. No full suite was run. Product code is
unchanged; no tests were run for this README-only edit.
