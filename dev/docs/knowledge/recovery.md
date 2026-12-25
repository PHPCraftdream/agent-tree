# Recovery and handoff: `recovery show`, `claim`, `release` (#94, §13)

How a new leader, in any harness, finds where the work stopped and takes control without
duplicating it. The design history is the Russian §13 note
[portable-memory.md](../design/portable-memory.md#p13) in `../design/` (history, not a
specification). Source: [`lib/work/tasks/recovery/`](../../../skills/agent-new/assets/lib/work/tasks/recovery)
(`claim.js`, `collect.js`, `observe.js`, `report.js`, `command.js`, `projection.js`), fencing in
[`lib/work/tasks/service.js`](../../../skills/agent-new/assets/lib/work/tasks/service.js), the launch
summary in [`memory.js`](../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle/memory.js).
The task and checkpoint documents themselves are described in [task-memory.md](task-memory.md).

## Commands

```
recovery show <address>
recovery claim <address> [<brief>] [--attempt <id>] [--take-over <epoch>]
recovery release <address> [<brief>] --claim <token>
task update <address> <brief> ... [--claim <token>]
checkpoint save [--area <area>] ... [--claim <token>]
```

No model, no backend call, no launch, no retry. A `<brief>` is a slug, filename or
`tasks/<name>`; without it the target is the area checkpoint. `release` also accepts the full
filename of a brief that has been closed since.

`decisions/` and `notes/` are listed with their subfolders, by relative path
(`notes/git/shared.md`). A subfolder with its own `charter.md` is another node's area and is not
entered; neither is a `decisions/` folder with a profile (`node.json`, `agent.ktav`), a private
folder (`_meta`, `prompts`, `prompt-journal`, `.git`) or a link. The walk stops at 4 folder levels
and 100 subfolders per tree, and `recovery show` names at most 40 notes; what is left out is
stated (`+N more not listed`, `+more in subfolders not listed`). The text report names the notes;
the json-v2 result carries `decisions` and `notes` as `{ total, paths, more_in_subfolders }` with at
most 40 paths, so an MCP client can read the files.

The text names one file per line, each with its own title: the first `# ` heading of the body
(after the metadata block, outside code fences). A heading that only repeats the file name (case,
spaces, punctuation and a brief's date stamp aside) says nothing, so the first prose line after it
is used instead: not a heading, rule, code, comment, managed record or front matter; none, then the
path alone. The title is data: control and invisible characters are dropped, it is cut at 100
characters, only the first 8 KiB of a plain file are read (never through a link) and only for the
first 40 files of each list. A note or decision with no `# ` heading has no title.

An open task that records neither `next_step` nor `goal` shows its topic instead of
`next: …; goal: …`: `<path> [status] — <topic>`. The topic follows the same rules, except that a
brief needs no heading: its first `# ` heading or prose line that says more than the file name.
In the launch message the topic stands in the `Open task briefs` list, and the summary's task line
is just `<path> [status]`.

In the `session new --memory` message paths come first and titles and topics take only the room
left, so they never push a path or a summary line out.

json-v2 and `recovery_show` deliberately carry no titles: their projection holds facts and no
document prose. A client that needs a title reads the file it is given.

## Paths

Every document path in the output opens as written:

| Output | Paths are relative to | Example |
| --- | --- | --- |
| `recovery show` text | `--cwd` | `.agents/builder/notes/git/shared.md` |
| summary of `session new --memory`, with its note and brief lists | the node's cell, where the executor starts | `notes/git/shared.md` |

The first lines of `recovery show` and of the summary's heading say which. With an `--agents-root`
outside `--cwd` the text writes `<agents-root>/builder/...` and says what the placeholder is:
absolute paths are never printed.

```text
Recovery: builder (read-only; control not taken)
  File paths are relative to the --cwd directory.
  ...
  Indexes: .agents/builder/index.md present; notes: 1
  Decision files:
    .agents/builder/decisions/retry-policy.md — Retry policy
  Notes:
    .agents/builder/notes/delivery-limits.md — Delivery limits
  Checkpoint .agents/builder/checkpoint.md:
```

The json-v2 fields keep their form, so existing readers are unaffected: `checkpoint.path`,
`tasks[].path` and `git.documents[].path` are relative to the agents root, `decisions.paths` and
`notes.paths` to the node. The added `path_base` names both bases as seen from `--cwd`:
`{ "documents": ".agents", "listings": ".agents/builder" }`, `"."` when the agents root is the
project itself, and `null` in both when it is outside (join with your `--agents-root` then).

## Reading is not taking control

`recovery show` writes nothing. It joins:

- published facts: managed checkpoint fields, open briefs (status, goal, next step), closed
  count, `decisions/`, notes, `index.md`, document links;
- local claims and the latest recorded attempt per target;
- Git: branch, `HEAD`, uncommitted path count; per document the last commit, commits since and
  uncommitted changes. For a committed, unmodified checkpoint, commits since it that changed
  files outside the agents root are counted apart; above zero, the text says below `next step`
  that the step may be done already (text only, not in json-v2). Where an attempt ran (`current`, `other` with branch and dirt,
  `foreign`, `missing`, `unknown`). Worktree paths are never printed. Git runs inside another
  directory only when this repository lists it as its worktree. When git cannot be started (a
  sandbox that forbids child processes, or no git), the text says so with the error code and
  another worktree is `unknown`; when git ran and failed, its exit status or error code is shown
  (text only);
- executors of the node and its subtree: session names, backend, lock status, unfinished
  detached runs. No native session id is read out.

Executor status: `idle` (no lock, no unfinished run), `active` (a live lock or a running run),
`unknown` (a leftover or suspected-orphan lock, a lost or unreadable run, a Git orphan flag),
`unavailable` (no local passport, or a restored profile with no session yet). A dead wrapper is
`unknown`, not `idle`: on the #43 stop the end of the Rush process did not prove the end of the
executor group. Unless status is `idle` and local state is complete, the report says not to
repeat a launch or external action. Saved text never grants a permission.

Local state: `available`, `restored` (passport restored from a profile), `partial` (attempt
history without a passport), `unavailable` (clean clone or never restored). Attempts, claims,
sessions and uncommitted work of the original machine are not in a clone, and the report says so.

## Ownership contract

- One claim per target (a brief, or the area checkpoint). `claim` returns a token
  `<epoch>.<48 hex>` once; private state keeps only its SHA-256. `show` never prints it.
- A held claim moves only with `--take-over <epoch>` naming the epoch the caller observed
  (compare-and-swap under the address task mutex, the one `task open` / `task done` use). Two
  leaders who observed the same epoch cannot both win: the loser gets `claim_conflict`.
- The token is not an identity. The holder is the trusted caller (environment or working
  directory, [`caller.js`](../../../skills/agent-new/assets/lib/foundation/state/caller.js)); no flag
  sets it. A token used by another caller is `claim_mismatch`.
- Authority: the tree owner may claim and take over anything. A specialist claims its own area
  checkpoint, or a brief of its own node or a descendant, and takes over only claims held by
  itself or its own descendants.
- Once a target has ever been claimed it stays fenced: `task update`, `task done` and `checkpoint save` need
  the current token, also after `release` (claim again). Never-claimed targets behave as before.
  So the former leader can confirm nothing after a takeover, with its old token
  (`claim_superseded`) or without one (`claim_required`).
- A claimed write is recorded under the claim's attempt id (`--attempt` at claim time, else
  `epoch-<n>`); a different `--attempt` on the write is `claim_mismatch`.
- A claim is local to one working copy. It does not fence another clone or machine.

Not fenced: `knowledge save` / `link` / `archive`, `decision record`, `send --task-resume` and
direct file edits. This is a guard against
accidents, not a security boundary: an agent with a shell can edit the private state file.

### For writers that confirm a result

`assertAttemptOwnership(agentsRoot, { address, brief }, { agent }, claim)` from
[`claim.js`](../../../skills/agent-new/assets/lib/work/tasks/recovery/claim.js): `brief` is the
open brief filename, omitted or `null` for the checkpoint; `agent` is explicitly `null` for the
tree owner; `claim` is the token or `undefined`. It returns `{ claimed: false }` for a
never-claimed target, `{ claimed: true, epoch, attempt }` for the holder, and throws
`TaskMemoryError` (`claim_required`, `claim_superseded`, `claim_mismatch`,
`private_state_invalid`, `invalid_context`) otherwise. Call it under the address task mutex, in
the same section as the write.

## Private state

Claims live in the ignored `_meta/<address>/task-memory.json` beside the attempts, as an
optional `claims` object keyed `checkpoint` or `task:<brief>`. The file stays version 1: state
written earlier has no `claims` and is read unchanged. A damaged claim record, or an unreadable
state file, refuses guarded writes before anything is published. An engine older than this
ignores `claims` and does not enforce them.

## `session new --memory`

The launch message carries a recovery summary (same facts, at most 2200 characters, safety rules
first) inside the unchanged 6000-character cap. Its note index names the files of `notes/` and its
subfolders under the same rules (at most 40). It holds managed checkpoint and task fields and the
headings of notes and decisions, not document bodies. It takes no control and carries no token or native session id; native
continuation is not required. A symlinked recovery document refuses the launch; any other read
failure is stated in the message.

## Outputs and refusals

Text carries the whole report. `--output-format json-v2` for `show` / `release` carries facts
only: ids, relative document paths, statuses, epochs, counts, Git and executor states; no prose,
holder, executor, worktree path or token. `claim` is text only and refuses json-v2 (`text_only`)
before writing, so a token is never issued into a suppressed output. The MCP tool `recovery_claim`
returns that text to its caller beside a document without the token ([mcp.md](mcp.md)).

Exit codes: 7 `claim_held`, `claim_conflict`, `mutex_busy`; 3 `agent_not_found`; 2
`task_not_found`; 1 the rest. `task update` and `checkpoint save` refuse claim codes with exit 1.

## Entry from each harness

The entry is the ordinary CLI, run from the harness shell tool:

```sh
node "<ENGINE>" recovery show <address> --cwd "<PROJECT>"
```

- Claude Code: the `/agent` skill (`/agent recovery show <address>`), or the line above.
- Codex, OpenCode, Rush: the line above; no skill, backend module or native session is needed.
  Run it from the project root to act as the tree owner; inside a cell, or with
  `AGENT_TREE_CALLER` set, the caller is that node.
- OpenCode has no backend here: it can lead through the CLI, but the engine does not launch
  nodes through it.

Order: `show`; inspect executors reported `active` or `unknown` before repeating anything;
`claim` (add `--take-over` only after checking the previous leader stopped); read the listed
documents; write with `--claim`; before handing over, `checkpoint save`, then `release`.

The tests use a stub backend. A live run on these four harnesses is described in
[session-loss-live-results.md](session-loss-live-results.md).

## Tests and verification

[`dev/test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/recovery/`](../../test/unit/core/coordination/ktav/snapshot-store/portable-memory/index/recovery):
`claim.test.js`, `report.test.js`, `folders.test.js` (subfolders of `notes/` and `decisions/`),
`command.test.js`, `scenario.test.js` (real processes: the #43
scenario, two concurrent takers, a clean clone), `full-loss.test.js` (the §15 chain, see
[session-loss.md](session-loss.md)). Verification is GitHub CI only.
