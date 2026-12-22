# Task close with a memory check: `task done` (#70, §12)

`task done` is the delegator's acceptance of a task. It needs a statement of what
was verified and what happened to the area's knowledge, and it keeps that
statement apart from the executor's own claim. Model-free. The design history is
the Russian §12 note [portable-memory.md](../design/portable-memory.md#p12) in
`../design/` (history, not a specification). Source:
[`closure.js`](../../../skills/agent-new/assets/lib/work/tasks/closure.js),
[`tasks.js`](../../../skills/agent-new/assets/lib/views/display/tasks.js) and
`commitTaskCell` in
[`task-commit.js`](../../../skills/agent-new/assets/lib/foundation/git/task-commit.js).

## Contract

```
task done <address> <brief-name-or-slug> --checkpoint <sha256> --verification <text> --ci <passed|failed|absent>
  (--knowledge <doc-id>@<sha256>... | --no-knowledge <reason>) [--claim <token>] [--confirm <cell-relative-file>@<sha256>]...
  (report on stdin)
```

- Every flag above except `--claim` and `--confirm` is required, and so is a non-empty report.
  A missing one refuses `report_required`; nothing is written.
- `--checkpoint` is the current revision (sha256 of the file) of
  `<address>/checkpoint.md`, as `checkpoint save` prints it. The file must be a
  checkpoint document with a saved record (`checkpoint_missing`), and the
  revision must match (`checkpoint_stale`; the message names the current one).
  It is checked under the cell mutex that `checkpoint save` also takes.
- `--verification` is what the closer checked. `--ci absent` closes the task but
  is recorded and reported as not verified by CI; there is no default, so a
  missing CI result never reads as success. `--ci failed` refuses `ci_failed`.
- `--knowledge` (repeatable) names a `charter`, `note` or `decision` document of
  the task's own area at its current revision (`knowledge_unknown`,
  `knowledge_stale`). `--no-knowledge` is the alternative for a change that needs
  no knowledge update, so a small fix does not need an empty note. Exactly one of
  the two forms.
- `--claim` is required once the task was ever claimed with `recovery claim`
  ([recovery.md](recovery.md)): only the current holder closes it. The former leader is
  refused with its old token (`claim_superseded`) or without one (`claim_required`), also
  when it retries a finished close. The token is neither recorded nor part of the digest.
- Text values are at most 2000 characters. Neither they nor the report may
  contain `<!-- agent-tree-close:`.

Who accepts comes only from the trusted caller context (`resolveCaller`), never
from a flag. An agent closes only a strict descendant's brief; on its own node `task open|done|resolve`
are refused with the next step (checkpoint, then report), while `task list` is allowed.

Every refusal before the first write is `pre_call_refusal` with `reason_code: task_done_<code>` in
json-v2 and over MCP, also for wrong operands, a missing node or task, an already closed brief and
`--confirm` ([json-output.md](../../../skills/agent/references/json-output.md)). A failure once a
write has started stays `unknown`: inspect before repeating.

## What the closed brief holds

After the author text: a marker carrying the digest of the request, the
`## Report` trailer (the closer's words), `## Executor claim` (the pinned
checkpoint's ID, revision and fields, copied as they were) and `## Acceptance`
(identity, verification, CI, knowledge pins or the reason for none). The engine
cannot tell whether the checkpoint describes this task: the pin is the closer's
statement that it was read and belongs to the accepted work.

## Navigation and index

The close moves the brief, so the same operation refreshes the managed part of the area's
`index.md` (created if absent, like any knowledge write; author text is not touched) and syncs
the local index, so `integrity check` is clean right after it. `task resolve` and `--task-file`
only read. `area handoff` and `area return` copy notes and never move a document; `move apply`
moves whole cells, whose index links are relative and stay valid.

Writing a brief does the same (#114): `task open`, `send --task`, `delegate task` and
`--task-resume` (also with `--detach`) refresh `index.md` and the local index before any backend
call. Under `current` the commit of `task open`, or of the turn, takes both; `off` changes files
only; `task` commits at the close. A failed refresh only warns on stderr: the brief stands, the
paid call runs and the exit code is unchanged. Lock order is cell → publication (`task open`), or
the publication mutex alone; no backend call runs under either.

A failure here never undoes the close: the result (and json-v2) carries
`navigation: { status: updated|unchanged|failed, index: synced|failed, error? }`, and repeating
the identical request finishes the update.

## Commits

| `cell_commits` | What the close commits |
| --- | --- |
| `current` | The whole cell, as before. |
| `off` | Nothing; no git call. |
| `task`, owner | Brief, confirmed tracked files, and the changed `checkpoint.md` and `--knowledge` documents at exactly the pinned bytes. `index.md` only with `--confirm index.md@<sha256>` (`checkpoint save` and `knowledge save` print that revision; it may name the bytes from before the close's own update). Without it a tracked `index.md` gets only the closed brief's link (moved or added) and nothing else; a staged or never committed `index.md` is left alone. |
| `task`, agent | Brief, unchanged-rule tracked files and the brief's link in a tracked `index.md`. Agents do not confirm file contents (H7), so the documents stay for the owner and are listed as uncommitted. |

Close documents go through the same screening as tracked files: staged content
wins, bytes that changed after validation are not published, another open task
tracking the same file makes it ambiguous. Unlike tracked files they are never
retained in the tracking store, so a shared `checkpoint.md` cannot block later
closes.

## Retry after an interruption

- Stopped before the brief moved: the next call replaces the half-written record,
  so there is one report. A report-only trailer written by an older engine is
  kept and only the claim and acceptance are added.
- Stopped after the move: repeat the identical command and report. The digest
  matches the closed brief, the brief is not rewritten; the index update and the commit are
  retried (under `current` only while the closed brief or the old link in `index.md` is
  still uncommitted). Any other
  request against a closed brief is refused as before (exit 2). The checkpoint
  may have moved on; its old pin is then left uncommitted and reported.

## Limits

- A failed task-mode close records a pending intent that publishes only
  byte-identical files. A later `checkpoint save` expires the whole entry, brief
  included: repeat the identical close, or commit by hand.
- There is no separate forced or cancel close. An abandoned task is closed with a
  reason in `--verification`, `--ci absent` and `--no-knowledge`.
- The engine does not query CI; `--ci` is the closer's statement.

## Tests

`dev/test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/task-close.test.js`
(in process over a real repository) and `task-open.test.js` beside it (brief writing). The shared fixture for other close tests is
`dev/test/helpers/lifecycle/task-close.js`. Verification runs in GitHub CI.
