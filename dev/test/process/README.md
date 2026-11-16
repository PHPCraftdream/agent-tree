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
| `misc/` | backend import scope, cheap token, `.gitignore` handling, fresh session ids |

Run one file with `node --test <file>`. They are slow (tens of seconds; the
compact case waits for two 30 second deadlines) and some are Windows-only and
skip themselves elsewhere, because the behavior they pin down belongs to
`cmd.exe` and `taskkill`.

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

Three cases keep their original assertion and are marked `todo`: the current
engine behaves differently, and no one has yet decided whether that is a
regression, a deliberate change, or an expectation from an older engine.

- `locks/runtime.pin-lock.test.js`: a fresh pin lock was expected to carry a
  `pid-hrtime-pin` token; the engine writes `pid-hrtime`.
- `locks/runtime.pin-lock.test.js`: `locks list` for an old pin token with a live
  PID and no pin holder was expected to be `reclaimable`; it reports `unknown`.
- `postcall/postcall-birth-session-compact.test.js`: compact after two
  identity-write deadlines was expected to exit 0; it exits 9 (degraded).

## Limits of the checks

`misc/wake-fresh-id.test.js` can pass when the process reads its snapshot after
the session id was already rewritten, which matters on a slow or CPU-capped
machine. The pin-downgrade case in `locks/runtime.pin-lock.test.js` passes even
if the v3 mechanism is absent. Neither can be made stronger without changing the
engine.
