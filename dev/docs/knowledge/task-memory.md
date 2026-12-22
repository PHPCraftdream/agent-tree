# Task memory: `task update` and `checkpoint save` (#93, §11)

This page documents the §11 task-memory CLI: `task update` extends an existing
open task brief and `checkpoint save` updates an existing area `checkpoint.md`,
both model-free and both publishing through the unchanged #90 knowledge
publication service ([knowledge-write-cli.md](knowledge-write-cli.md),
[knowledge-publication.md](knowledge-publication.md)). There is no second
registry: the stable assignment lives in the brief/`checkpoint.md` documents
themselves (a managed Ktav body region plus metadata), and the execution facts
(executor, worktree, attempt timestamps) live only in an ignored private
service file. The design history is the Russian §11 note
[portable-memory.md](../design/portable-memory.md#p11) in `../design/` —
that directory is history, not a specification. Source:
[`skills/agent-new/assets/lib/work/tasks/`](../../../skills/agent-new/assets/lib/work/tasks)
(`record.js`, `recovery/private-state.js`, `service.js`, `command.js`, `projection.js`);
dispatch wires the commands in
`skills/agent-new/assets/commands/dispatch.js`.

## Scope and boundaries

- §11 extends the existing task briefs and the existing per-area
  `checkpoint.md`; it does not create a parallel task store. It separates the
  stable assignment (goal, criteria, dependencies, status, next step, knowledge
  links) from execution attempts (executor/worktree private state).
- Model-free throughout: no backend call, no model, no paid stage.
- No `move`/`apply` semantics, and none of the #92/#66 or §13 work is touched here.
  Closing (§12) is [task-close.md](task-close.md); MCP access to both commands is [mcp.md](mcp.md) (#96).

## Commands and flags (exact)

```
task update <address> <brief-name-or-slug> [--goal <text>] [--criteria <list>] [--depends-on <list>] [--status <planned|in_progress|blocked|handoff|review>] [--next-step <text>] [--links <list>] [--attempt <id>] [--claim <token>]
checkpoint save [--area <area>] [--goal <text>] [--done <list>] [--decisions <list>] [--blockers <list>] [--verification <text>] [--next-step <text>] [--links <list>] [--attempt <id>] [--claim <token>]
```

`--claim` is required once a target has been claimed for recovery; see
[recovery.md](recovery.md).

Flags are validated against `COMMAND_FLAGS` in
`skills/agent-new/assets/lib/foundation/state/args.js` (`task.update`,
`checkpoint.save`). Global flags: `--cwd <project>`, `--agents-root`,
`--output-format json-v2`. There is no `--json`, and no `--id`,
`--expected-revision`, `--path` or `--owner`: the target and revision come from
the resolved document itself.

- Neither command reads stdin.
- `<list>` values are comma-separated or a JSON array of strings; the empty
  string is the explicit empty list. Entries are trimmed and must be non-empty;
  at most 64 entries of at most 500 characters. Text fields are at most 2000
  characters. `--depends-on` and `--links` store stable document IDs only.
- `--attempt` is a lowercase identifier (letters, digits, `.`, `_`, `-`, at
  most 64 chars) and defaults to `main`.
- `--status` is one of `planned|in_progress|blocked|handoff|review`.
- An empty text value clears that field; an empty list clears that list field.
  Clearing all fields (and passing `--links ""`) removes the managed region
  entirely from the document body.
- At least one field or `--links` is required — a call with no fields refuses
  `invalid_request`.
- `--links` updates `metadata.links`; `--depends-on` stores task document IDs
  (self-dependency is refused `invalid_request`).

## Authority and resolution

- `task update` validates the address before any agent lookup or brief
  resolution, then resolves the brief with the existing `task resolve` rule:
  unique slug, exact filename or `tasks/<name>` all send the RESOLVED brief
  filename (never the raw slug/path) into the request. An ambiguous or missing
  open brief is a typed refusal. A missing agent refuses `agent_not_found`
  (exit 3), a missing brief `task_not_found` (exit 2), other refusals exit 1,
  and a locked or busy cell task mutex exits 7 (`mutex_busy`).
- Trusted context is explicit for the shared service: `{ owner, agent,
  worktree }` where `agent: null` means the tree owner and a specialist names
  its own address as both `owner` and `agent` (so a specialist literally named
  `owner` is `{ owner: 'owner', agent: 'owner' }`, distinct from the tree
  owner `{ owner: 'owner', agent: null }`). A missing `agent` field is refused
  `invalid_context`; identity is never derived from the target address.
- Authority is checked in the service BEFORE any lock, read or write (direct
  API calls included): the tree owner may update any node; a specialist may
  update only its own node or a descendant (`own/descendant`). The document
  metadata `owner` is the trusted caller (the tree owner label `owner`, or the
  specialist address), not the target cell address. `checkpoint save` keeps
  the knowledge-module area authority: a specialist defaults `--area` to its
  own area and any other area refuses `forbidden`, the tree owner must pass
  `--area` explicitly, and the result flows through the same
  discovery/navigation/index/git pipeline.
- `task update` never creates, moves or closes a brief; only `task done` closes
  one ([task-close.md](task-close.md)) and it pins the area checkpoint. Legacy
  brief adoption (below) rewrites the file in place at the same path.

## Markdown and document contract

- Legacy briefs and `checkpoint.md` files (no §5 metadata block) are adopted
  in place on the first update/save: a deterministic stable `doc-…` ID is
  assigned (`deterministicDocId`, sha256-derived from a namespace, the address
  and the key), `kind` and `key` metadata are filled, and existing metadata IDs
  are always preserved.
- Before publication the service collects all discovered areas and verifies
  the chosen ID belongs only to the target document; a deterministic (or
  existing) ID already declared by any document at another path refuses
  `id_conflict` without changing the foreign document or the target and
  without recording a private attempt. The returned publication path is
  re-checked against the expected target before a private attempt is recorded.
- The metadata block remains the §5 contract (`kind` `task`/`checkpoint`,
  `key`, `owner`, `links`, `sources`, `superseded_by`, `verified`); this layer
  touches only `links` via `--links`, and everything else (including
  `verified` clearing rules) stays the unchanged §8 knowledge behavior.
- The managed body region is delimited by HTML comment markers
  `<!-- agent-tree-task:start/end -->` (briefs) or
  `<!-- agent-tree-checkpoint:start/end -->` (`checkpoint.md`) and contains a
  strict Ktav object: task fields `goal`, `criteria`, `depends_on`, `status`,
  `next_step`; checkpoint fields `goal`, `done`, `decisions`, `blockers`,
  `verification`, `next_step`.
- Every author byte outside the region and metadata is preserved (BOM, CRLF,
  comments). Ambiguous markers (nested/duplicate start markers, an end without
  a start, a marker inside a fenced code block) refuse `ambiguous_markup`;
  invalid Ktav refuses `invalid_markup`. There is no stdin body replacement:
  the body is only ever this merged region patch.
- Navigation `index.md` and the derived snapshot are refreshed through the
  unchanged #90/#8 service. The Git policy (`cell_commits` `current`/`task`/
  `off`) is respected: `task` defers the commit to task close, `off` skips,
  `current` commits exactly the operation document plus the navigation index
  through the existing publication plumbing — never `git add -A`.

## Private state separation

- Executor, worktree, attempt and observed timestamp are recorded in the
  ignored service file `.agents/_meta/<address>/task-memory.json` (version 1,
  `tasks`/`checkpoints` sections with per-attempt maps, plus the optional
  `claims` of [recovery.md](recovery.md)). This file is never published and a
  clean clone lacks it: the published assignment and checkpoint restore fine
  without it. It grants no authority: `recovery` reads it to report attempts,
  and its claims only narrow who may write.
- Repeating the same request with the same attempt and unchanged public
  document is an exact no-op — document and private bytes unchanged. A new
  `--attempt` records a new private attempt without creating a second task or
  document. The same attempt with changed public state updates the timestamp.
- A private write failure after publication yields a partial result: the
  document may already be published, the command exits 1, and a retry with the
  same request completes the private record. The published document is never
  rolled back by overwriting author text.
- Concurrency: the task mutex is bound to the resolved `--agents-root` at
  `<root>/_meta/<address>/locks/_cell.mutex` (the same file/label used by
  `task open`/`task done`, serializing with them) and wraps read + publication
  + private write; the #90 publication mutex applies inside; CAS over the
  current content hash (`expectedRevision`) guards manual or racing edits and
  refuses `revision_conflict`/`stale_write` without overwriting.
- Symlinks are never followed: the lock directory chain and the mutex file are
  verified no-follow before locking (symlink or non-directory/non-regular
  entries refuse `unsafe_path`), brief name resolution checks every directory
  from the root through `<address>/tasks/done` no-follow, and document reads /
  private-state writes use the no-follow publication primitives.

## Outputs, refusals and JSON v2

- Text output is a header `Task update: <status> (area=<area>, id=<id>)` /
  `Checkpoint save: ...` followed by document, navigation, index, git and
  private lines. The private line shows `stored`/`unchanged`/`failed`; no
  bodies, prose or absolute paths are printed.
- Success/partial machine outcomes are `task_update_<status>` /
  `checkpoint_save_<status>`. A partial result exits 1 with
  `outcome: partial` and `safe_next_action`
  `review_partial_result_no_automatic_retry`.
- Refusals are `pre_call_refusal` outcomes `task_update_<code>` /
  `checkpoint_save_<code>`. Exit codes: 7 for `locked`/`mutex_busy`, 3 for
  `agent_not_found`, 2 for `task_not_found`, else 1.
  `retry_from_start` for `stale_write`/`revision_conflict`/
  `publication_locked`/`mutex_busy`; `correct_request` for request, context,
  scope, path, metadata, markup and `task_not_found`/`agent_not_found`
  errors; `inspect_state_no_retry` otherwise.
- `--output-format json-v2` reuses the safe knowledge publication allowlist
  projection ([knowledge-write-cli.md](knowledge-write-cli.md)) with the
  public `operation` restored to `task update` / `checkpoint save`. No bodies,
  prose, private state or paths beyond safe relative document paths appear;
  an invalid stage yields no result
  ([projection.js](../../../skills/agent-new/assets/lib/work/tasks/projection.js)).

## Checkpoint rules and interval

- Update the checkpoint on a stage change, when a blocker appears or resolves,
  at handoff, and before normal task completion whenever the state changed.
- The engine records only observed facts (stable IDs, revisions, private
  attempt timestamps). The agent formulates the meaning — goal, done,
  decisions, blockers, verification, next step, knowledge links — and only
  explicitly reported state is persisted. A crash before a call loses
  unreported thoughts; no recovery is promised.
- For long work the supporting harness is responsible for calling
  `checkpoint save` on its own interval. Neither the installer nor these
  commands create any active background task, timer, cron job or daemon.
- Handoff and recovery read the published Markdown and manifests; they do not
  need the original TaskList, and clean clones receive only the published
  facts.

## Tests and verification

- Unit tests live under `dev/test/unit/core/coordination/ktav/snapshot-store/
  portable-memory/index/task-memory/`: `record.test.js`,
  `private-state.test.js`, `service.test.js`, `command.test.js`,
  `projection-dispatch.test.js`, `guards.test.js` (trusted identity/authority,
  address-first validation, root-bound no-follow mutex, deterministic-ID
  collisions, resolved brief references), plus a real-process CLI regression
  `cli.test.js` (slug and `tasks/<name>` reference forms).
- 100% line/function coverage target for the new files; structure limits
  (≤500 lines per file, ≤7 directory entries) apply.
- Verification is CI-only: `npm test`, `npm run test:coverage`,
  `check:tests`, `check:embedded`, `check:structure`, `check:artifacts`, and
  the portable memory docs check. No tests or checks were run locally by the
  executors of this task.

## Limitations

- No stdin body ingest; the body is only the merged managed region.
- No arbitrary path, ID or expected-revision override via flags.
- No move/rename/close semantics; briefs are never created, moved or closed by
  `task update`.
- No background scheduler of any kind.
- A clean clone lacks the private attempt history (`.agents/_meta/`).
- Legacy files are adopted only on the first update/save — reads never mutate.
- The checkpoint is one document per area (`<area>/checkpoint.md`).
