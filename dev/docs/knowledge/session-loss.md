# Total loss of sessions: the end-to-end check (#97, §15)

One chain over real CLI processes and real git in a throwaway directory: an assignment, a
decision with its rejected approach, partial work, a checkpoint, the loss of every native
session and of the index, a hand edit and a moved note, recovery by another backend, the
finished result, the close and a clean clone. The design history is the Russian §15 note
[portable-memory.md](../design/portable-memory.md#p15) in `../design/` (history, not a
specification).

Test: [`full-loss.test.js`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/recovery/full-loss.test.js).
Verification is GitHub CI only. The commands it drives are described in
[recovery.md](recovery.md), [task-memory.md](task-memory.md) and [task-close.md](task-close.md).

**This is not a live run.** Stub backends stand in for harnesses, without a network or a
model. A stub cannot reason, so the test shows that the facts are **present and reachable**
from what a new executor is given, not that a model understands or follows them. The commands
an executor would run are run by the test. For the voluntary live run see
[session-loss-live-run.md](session-loss-live-run.md).

## The scenario

1. Two nodes, `builder` and `keeper`; `cell_commits=current`, so the engine commits for real.
2. Brief, decision (reason and rejected approach), a note, partial source work, two claims,
   `task update`, `checkpoint save`.
3. The next turn is cut: the stub leaves half of a change in the source and kills the engine
   process. The session lock stays.
4. Loss: the stub's session store, the stub backend itself and the derived index are deleted.
5. By hand: text is appended to the decision and the checkpoint, the note file is renamed.
6. Recovery: `recovery show`, then `session new --memory` on a second backend.
7. Take-over, continued work, close by the delegator, clean clone.

## Criteria and assertions

"Files it points to" means the checkpoint, briefs, notes and `decisions/` entries named by the
`recovery show` output or by the launch message.

| §15 criterion | Subtest | What is asserted |
| --- | --- | --- |
| The next step is found | another backend is given the reason ... | `next step:` is in the `recovery show` output and in the launch message |
| The reason of the decision is found | same | Neither text holds it; the files it points to do, checked for each text separately |
| The rejected approach is found | same | Same check. Whether a model then avoids it is **not** tested |
| Active or unknown work is not duplicated | the turn is cut ... | A second `send` exits 7 (busy) and the backend is not called again |
| | another backend is given ... | `Executors: active`, `Do NOT repeat`, the uncommitted source and `HEAD` are reported |
| | control moves only by take-over ... | `claim` without `--take-over` is `claim_held`; no backend call after recovery |
| No claim or close without current ownership; the former executor confirms nothing | control moves only by take-over ... | Old token: `claim_superseded`; no token: `claim_required`; documents unchanged |
| | the new executor finishes ... | `task done` without a token and with the former token is refused |
| A hand edit is detected by revision and not lost | a hand edit and a moved note ... | `index sync` reports the rename and both changes |
| | a hand edit is detected by revision ... | `knowledge save --expected-revision` of the old text is `revision_conflict`; bytes unchanged |
| | the new executor finishes ... | The old knowledge pin is `knowledge_stale`; hand text survives `checkpoint save` |
| Authority is not widened | text saved in memory ... | Writing or claiming `keeper` and closing its own task are refused; `keeper` is unchanged; the launch has the default policy |
| Documents are readable without the engine | a clean clone ... | Decision, checkpoint, closed brief and note are read as plain files |
| The deleted index is rebuilt to an equivalent one | native sessions and index are lost ... | `index rebuild` writes the same bytes; `integrity check` passes later |
| | a clean clone ... | The clone's rebuilt index equals the original bytes |
| Nothing private is published | a clean clone ... | No claim token, native session id or absolute path in any commit; from `_meta` only `config.json` |
| A clone says local state is unavailable | a clean clone ... | `Local state: UNAVAILABLE`, `Executors: unavailable`, no claims |

`_meta/config.json` is committed on purpose: it is the format fence and holds only the format
number. Everything else under `_meta` stays ignored.

## Limits seen while building the check

Read from the code while the check was written.

- The launch message and `recovery show` name the files of `notes/` and `decisions/` with their
  subfolders, within the limits in [recovery.md](recovery.md). This chain moves a note only
  inside `notes/`.
- `index sync` does not refresh the navigation `index.md`. After a hand move its link is stale
  until the next knowledge write in that area.
- `task update` and `checkpoint save` take the current file and merge their fields; they do not
  notice that someone edited it. Detection by revision is `knowledge save
  --expected-revision` and the `task done` pins.
- The recovery summary in the launch message is cut at 2200 characters. The next step and the
  `decisions/` line come first; with many open tasks the end of the task list can be cut,
  while `recovery show` is not.
- `task done` moves the brief without updating the derived index; run `index sync` before an
  `integrity check`.
- A claim fences one working copy only.
