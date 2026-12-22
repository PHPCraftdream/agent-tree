# Knowledge move (#92, §9)

`knowledge move preview|apply|resume|rollback` moves ONE note document between
two discovered portable-memory areas while keeping its stable ID, recomputing
every affected relative Markdown link and both navigation indexes, and doing so
through a resumable, journaled, reversible lifecycle. It is the §9 step of the
portable-memory plan; the design background is
[portable-memory.md](../design/portable-memory.md#p09) — note that the design
doc is historical Russian notes, not a current specification. The publication
foundations it reuses are [knowledge-write.md](knowledge-write.md) (planners),
[knowledge-publication.md](knowledge-publication.md) (#90 service) and
[knowledge-write-cli.md](knowledge-write-cli.md) (#91 CLI style). The module
lives under
[`skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/`](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move).

## Scope and boundaries

- One note document only (`kind: note` stored under `<pathPrefix>/<area>/notes/…`).
  A node move (subtree relocation) is the separate `move preview|apply` family;
  a superseded mark is `knowledge archive`. Metadata block bytes are never
  touched — only body relative links are recomputed, so the stable ID survives.
- Moves are within or between discovered areas; the destination path is
  `<pathPrefix>/<to-area>/notes/<same relative subpath>`.
- No model or backend call anywhere; no `--json` schema 1 (schema 2
  `--output-format json-v2` only).
- Domain planner/publication errors pass through unchanged
  (`KnowledgePublicationError`, `KnowledgeWriteError`, `MarkdownDocumentError`,
  `MarkdownIndexError`, `PortableMemoryError`); only move-specific errors are
  introduced by the module.

## Module map

| File | Role |
| --- | --- |
| [model.js](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/model.js) | Constants, `KnowledgeMoveError`, context/request validation, area/path math, dependency seam |
| [links.js](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/links.js) | Pure relative-link scanning and recomputation for the moved note and incoming docs |
| [plan.js](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/plan.js) | Pure planner: target resolution, changes, findings, plan id, status |
| [store.js](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/store.js) | Plan record validation and the append-only journal under `_meta/knowledge-moves/<id>/` |
| [git.js](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/git.js) | Git publication stage per area through `commitTaskSnapshot` |
| [lifecycle.js](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/lifecycle.js) | Journaled apply/resume/rollback executor |
| [service.js](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/service.js) | Orchestration behind the shared mutex; trusted-context derivation |
| [move-command.js](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/move-command.js) | CLI entry: flag parsing, outcomes, refusals |
| [projections.js](../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/projections.js) | `projectKnowledgeMoveResult` (json-v2 allowlist) |

## Commands and flags

| Command | Flags |
| --- | --- |
| `knowledge move preview` | required `--id`, `--to`; optional `--area` |
| `knowledge move apply` | required `--id`, `--to`, `--plan`; optional `--area` |
| `knowledge move resume` | required `--operation` |
| `knowledge move rollback` | required `--operation` |

Global flags: `--cwd`, `--agents-root`, `--output-format json-v2`. The verb
`move` under `knowledge` accepts exactly `area, id, to, plan, operation` in
`COMMAND_FLAGS` (`skills/agent-new/assets/lib/foundation/state/args.js`), and
each action refuses flags outside its own list plus the globals
(`move-command.js` `assertActionFlags`). `--plan` must be the 64-character
lowercase hex plan id returned by preview.

## Trusted context and authority

The CLI derives a trusted context from the resolved caller, exactly as #91:
tree owner → `{ owner: 'owner' }`, specialist → `{ owner: agent, agent }`
(`knowledgeMoveContext` in `service.js`). Authority:

- Source area resolution mirrors §8 (`resolveRequestArea`): the tree owner must
  name `--area`; a specialist defaults to its own address and naming another
  area refuses `forbidden`.
- Write authority is checked per real discovered area (`canWriteArea`): the
  tree owner may write any area; a specialist only its own area, never a
  descendant. Per §8 a move between areas is therefore performed by the owner:
  a specialist preview of one is `blocked`.
- The destination area and every incoming-link document area are checked before
  any write (blockers, below) — a link the caller may not edit is an obstacle,
  never skipped. `resume`/`rollback` check the caller (`assertPlanAuthority`)
  against every area the stored operation touches.

## Stored state is untrusted

The plan digest detects damage, not intent: anyone who can edit `plan.json` can
recompute it. `resume`/`rollback` therefore verify, before any write:

- the record's `operation_id` equals the requested one and its `path_prefix`
  equals the current one (`state_invalid`);
- change paths are unique (case-insensitively); document create/delete are
  exactly `to.path`/`from.path`, both under `notes/` with the same sub-path, in
  different areas; navigation is only `index.md` of the source or destination
  area (`state_invalid`);
- against the tree as it is now (`assertPlanTargets`): each path's real
  discovered area is the recorded one; link updates touch only portable memory
  documents (never private entries or nested cells); at least one end of the
  note is such a document and neither end lies inside a nested cell
  (`state_conflict`);
- the moved note and every link update equal what `links.js` derives from the
  recorded `original`; navigation equals its `original` outside the managed block
  (a block appended or created adds nothing but the block and its line break)
  (`state_invalid`).

What this cannot verify: the lines *inside* a navigation block (and the block
`rollback` restores from `original`) are taken from the record; so is the
`original` itself, which is bound only through the hashes of the files on disk —
two originals that derive the same bytes (different spellings of one link) are
indistinguishable.

A completed or rolled-back operation is only reported, so these checks do not
apply to it.

## Plan, findings and plan id

Preview is read-only: no lock, no `_meta` writes. It returns `planId`, the
sha256 over the canonical JSON of the plan inputs (version, operation,
pathPrefix, sorted discovered areas, actor (`context.agent` or null), id,
`from {area, path, revision}`, `to {area, path}`, stored snapshot revision,
change tuples `[path, action, role, expectedRevision, contentHash]` and finding
tuples) — see `computeMovePlanDigest` in `plan.js`. Status is `ready`,
`blocked` or `unchanged`; any `error`-severity finding blocks preview and apply.
While a move is unfinished and both ends hold the note, the requested area's copy
is resolved as the source, so the plan reports `operation_in_progress` instead of
`ambiguous_target`. Once that move has already removed the source, preview and
apply refuse `interrupted_operation` instead of `target_not_found`.

| Finding | Severity | Meaning |
| --- | --- | --- |
| `destination_conflict` | error | destination path occupied or inside a nested cell, or the destination probe failed unsafely |
| `destination_forbidden` | error | caller not authorized for the destination area |
| `incoming_link_forbidden` | error | an incoming-link document sits in an area the caller cannot edit |
| `link_destination_unsupported` | error | percent-encoded or unrenderable relative destination in the moved note |
| `operation_in_progress` | error | an unfinished move exists (the finding carries its operation id) |
| `same_area` | info | destination area equals the source area: unchanged no-op |

## Relative links

`links.js` scans Markdown outside fenced code blocks, HTML comments and inline
code spans and rewrites, in both the moved note and every incoming document
(legacy documents allowed):

- reference definitions, inline links and image destinations;
- `?query`/`#fragment` suffixes are preserved; `<…>` angle destinations stay
  angle-wrapped; bare destinations are wrapped in `<…>` only when needed;
- self-links inside the moved note follow the document; outgoing relative
  destinations in the moved note are all recomputed.

Explicit limitations: percent-encoded destinations are not rewritten (a blocker
on the moved note, silently skipped on incoming docs); indented code blocks are
not fenced-aware; multi-line link titles and link-label parsing are not
supported; documents with invalid metadata are skipped; the navigation index's
authored text outside the managed region is not scanned for incoming links.
Metadata block, BOM and CRLF bytes are always preserved.

## Navigation

Both navigation indexes — source area and destination area `index.md` — are
replanned with `planKnowledgeNavigation` from the post-move document set. An
absent index is created only when its area still has post-move documents.
Index changes go through the same staged change list as the documents.

## Apply and journal

`apply` recomputes the full plan under the shared §8 publication mutex
`_meta/locks/_knowledge-publication.mutex` (the same lock as `knowledge
save|link|archive` and `decision record`), then refuses `interrupted_operation`
(an unfinished move exists), `blockers_present`, `stale_plan` (the plan id
differs from the recomputed one) or `state_conflict` (a precondition pass
fails) before any write. A same-area plan returns `unchanged` with no operation
id. Otherwise it generates a v4 UUID operation id, writes the private plan
record `_meta/knowledge-moves/<operation-id>/plan.json` (original and next
snapshots; re-validated with a digest recheck on every read) and an append-only
`journal.jsonl`, then executes ordered steps: create destination note, update
incoming-link documents (sorted by path), update/create navigation indexes
(sorted by path), delete the source note, sync the derived snapshot (CAS on the
snapshot revision bound at sync time), publish git per area, then `complete`.
Missing sub-directories of a nested note (`notes/a/b.md`) are created after the
write intent, one level at a time, refusing symlinks; `rollback` recreates the
source ones the same way.

Journal rows are `{ step, status: 'intent'|'done'|'failed', path?, role?,
area?, note?, revision?, omitted? }` with steps `begin`, `write`, `delete`,
`index`, `git` (per area: an `intent` before the commit, then a
`committed`/`unchanged`/`skipped`/`deferred`/`conflict`/`failed` outcome),
`complete`, and the rollback steps `rollback`, `rollback_file`,
`rollback_index`, `rolled_back`.

## Resume

`knowledge move resume --operation <uuid>`: a completed operation returns
`published` with index/git reconstructed from the journal (no writes and no git
publication); a rolled back operation refuses `already_resolved`; a rollback in
progress refuses `rollback_in_progress`. Before any write it reconciles every
change against the journal and disk: a `done` row must match the final content,
final content with an `intent` row is confirmed, pre-state is pending, anything
else refuses `state_conflict`; then it continues the remaining steps. A
`partial` result leaves the operation incomplete for another resume or a
rollback.

Ownership: equal bytes prove nothing. A file in the final state counts as this
operation's work only when the journal holds an intent to write that path, and
a later `stale_write` failure (the write provably did not land) cancels it.
This applies to `resume` and `rollback`, so a rollback never removes or reverts
a foreign file that happens to match the plan.

## Rollback

`knowledge move rollback --operation <uuid>` reverses an UNCOMPLETED operation
only: completed refuses `completed_refused`, already rolled back refuses
`already_resolved`, and any git-committed area refuses `git_committed` —
including a commit that landed without its journal row; when that cannot be
determined the rollback refuses `state_conflict`. All changes are verified
before the first write (state `initial` journals
`rollback_file done note 'not_landed'`; state `final` is reversed; anything
else refuses `state_conflict`). Reversal walks the plan in reverse order — the
created note is removed with a hash CAS, updated documents are restored to
their exact original bytes with a hash CAS, and the deleted source is recreated
only when absent — then re-syncs the derived snapshot and journals
`rolled_back`. A partial rollback failure returns `partial`; a retry rollback
finishes it.

## Git policy and concurrency with §8

The git stage follows `cell_commits`: `off` → `skipped`, `task` → `deferred`,
`current` → commit each affected area's exact moved paths (writes and removals)
through `commitTaskSnapshot` under the git mutex. It checks that the agents
root is the bound project tree (otherwise `git publication refused`), runs the
repository guards, per-file `git check-ignore -q` and
`git diff --cached --quiet -- :(literal)<cellPath>` (foreign staged changes on
our paths → `conflict`), and verifies disk SHA-256 hashes against the plan
before committing — never `git add`. §8 publication pending state is left
untouched; a failed or conflicting git stage keeps the operation incomplete for
resume.

Each area is journaled on its own: `git intent` before the commit, `git done`
right after it. The commit message is unique per operation and area
(`knowledge move: <doc-id> (operation <uuid>, area <area>)`), so an intent
without `done` is resolved by `git log --all --fixed-strings --grep=<message>`:
found — the area is journaled committed and not committed again; not found —
it is published normally; git cannot answer (or the root is not bound) —
`resume` returns a failed git stage and `rollback` refuses. A commit reachable
from no ref is not found. After an interruption between the ref update and the
index install, the git index and a stale `index.lock` may need the manual
alignment git itself asks for.

Under `current`, before any commit each path is compared with `HEAD`
(`git ls-tree`, `git hash-object`) and the index: a removal `HEAD` does not
hold, or a write `HEAD` already holds, with nothing staged, is left out of the
commit and of `committed` (the paths are recorded as `omitted` on the intent
row, so a later `resume` reports the same list). An area with nothing left is
journaled `unchanged`: it needs no commit, is not published and does not make
the stage `partial`; if every area is such, git is `not_needed` and the move
completes.

A repository guard or `.gitignore` skip after at least one area was committed
yields git `partial` with the reason, move status `partial` and error
`git_partial`; the operation stays open for `resume`. If the skip is permanent,
set `cell_commits=off` (or `task`) and resume: the operation completes and
still reports git `partial`. A skip with nothing committed stays `skipped`.

## Result shape and errors

```text
{ version: 1, operation: 'move', action, status, partial, operationId, planId,
  id, from: { area, path }, to: { area, path },
  changes: [{ path, action, role, revision }],
  findings: [{ code, severity, detail, path?, area?, operation? }],
  index, git, error }
```

Preview has `operationId`, `index`, `git` and `error` null. Apply/resume/
rollback carry `index {status: synced|unchanged|skipped|failed, revision,
snapshotRevision, error}` and `git {policy, status, reason, committed}`, where
git `status` is `not_needed|skipped|deferred|committed|partial|conflict|failed`.

`KnowledgeMoveError` codes: `invalid_options`, `invalid_context`,
`invalid_request`, `forbidden`, `target_not_found`, `ambiguous_target`,
`invalid_target`, `area_not_found`, `unsafe_path`, `interrupted_operation`,
`blockers_present`, `stale_plan`, `state_conflict`, `state_invalid`,
`unknown_operation`, `already_resolved`, `rollback_in_progress`,
`completed_refused`, `git_committed`, `publication_locked`,
`publication_failed`.

## CLI outcomes and exit codes

- Preview `ready`/`unchanged` exit 0 (`knowledge_move_preview_ready` /
  `knowledge_move_preview_unchanged`, next action `none`); a `blocked` preview
  exits 1 with machine outcome `success`, reason
  `knowledge_move_preview_blocked` and `resolve_blockers_no_automatic_move`.
- Apply/resume/rollback success (`published`/`unchanged`/`rolled_back`) exit 0
  with `knowledge_move_<action>_<status>`; `partial` exits 1, machine outcome
  `partial`, next action `review_partial_result_no_automatic_retry`.
- Refusals exit 1 (`publication_locked` exits 7) with reason
  `knowledge_move_<code>` and safe next action: `stale_plan`/`stale_write`/
  `revision_conflict`/`publication_locked` → `retry_from_start`; request/
  target/area/metadata errors → `correct_request`; `blockers_present` →
  `resolve_blockers_no_automatic_move`; everything else
  `inspect_state_no_retry`. Always `work_started: false`,
  `paid_stage: not_started`, `ids: {}`.
- Text headers: `Knowledge move preview: <status> (id=…, from=…, to=…,
  plan=…)`, `Knowledge move: …`, `Knowledge move resume: …`,
  `Knowledge move rollback: …`; refusal line
  `Knowledge move refused (<code>): <message>`.

## JSON v2 projection

The envelope command is `knowledge move`. `projectKnowledgeMoveResult`
allowlists version/operation/action/status/partial/operationId/planId/id/
from/to/changes/findings/index/git/error; invalid revisions normalize to null,
git committed paths are filtered to safe relative paths, and a malformed
required part yields no `result` at all (undefined). There is no `--json`
schema 1.

## Tests and CI verification

Unit tests live in
[`dev/test/unit/core/process/markdown/knowledge-move/`](../../test/unit/core/process/markdown/knowledge-move)
(fixtures, links, plan, store, git, recovery) and a flow suite under
`dev/test/unit/core/process/markdown/knowledge-move-flow/` (service
preview/apply/resume/rollback, command, projection, real-process CLI e2e).
This change is static-only authoring: no commands or tests were run locally;
verification is CI-only via `npm test`, `npm run test:coverage`,
`npm run check:tests`, `npm run check:embedded`, `npm run check:structure` and
`npm run check:artifacts`, with the 100% line/function coverage gate for the
new files, the 500-lines-per-file limit and the 7-entries-per-directory limit.

## Limitations

- Notes only: charter, decisions and tasks documents cannot be moved with this
  command.
- Rollback exists for interrupted operations only; a completed move is final
  here (reverse it with a second move).
- Percent-encoded link destinations, indented code blocks, multi-line titles
  and link labels are outside the rewriter's scope (see Relative links).
- Only one unfinished move may exist at a time (`operation_in_progress`).
- Git publication requires the agents root to be the bound project tree.
