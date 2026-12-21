# Area return (`area return`, task #47)

`area return` is a separate, model-free lifecycle that returns a specialist's whole area to
its DIRECT parent: the specialist hands back its cell, selected notes travel to the parent,
a portable owner map proves the return, and the former specialist retires. It never changes
the area-handoff plan format and makes no backend call — every stage is local.

## Ownership and command grammar

The specialist requests; the direct parent (or the tree owner) decides. Actions and
aliases (`lib/area-return/commands.js`, `ACTION_ALIASES`):

- `area return preview <address> --notes <path,...> [--to <parent>] [--topic <text>]
  [--on-conflict fail|skip] [--resolve <path>=skip|<path>] [--json]` — read-only.
- `area return request <address> --operation <UUID> --notes <path,...> [...] [--json]`
  (aliases `prepare`/`propose`; shorthand `area return <address>` with `--operation`/
  `--notes` flags; `--resolve` is repeatable) — records the immutable plan and exits 5.
- `area return status|accept|reject|resume|rollback <operation-id> [--reason "..."] [--json]`
  (aliases `approve`/`confirm` → accept, `refuse`/`decline` → reject,
  `apply`/`finalize`/`continue` → resume).

Scoping is enforced in the module itself (`assertPreviewScope`/`assertRequestScope`/
`assertParty`/`assertDecider`): preview inside the caller's subtree; `request` only the
specialist itself; `accept`/`reject` only the direct parent or the tree owner;
`status`/`resume`/`rollback` either party or the owner. Authorization failures die with
exit 1; every typed outcome is a `ReturnRefusal` (exit 4, or 5 for a successful pending
request) routed through `finishReturn` (`outcome.js`).

A request re-issued with the exact same ID and plan is idempotent (`requestMatches`);
a different plan under the same ID is `area_return_operation_conflict` (exit 4).

At most ONE unfinished return exists per specialist (its address fixes the parent pair):
while another operation is `awaiting_approval`/`accepted`/`in_progress`/`rolling_back`,
`request` and a fresh `accept` of a different ID refuse `area_return_operation_conflict`
with an `operation_conflict` finding naming the running operation — before any scan,
manifest, receipt or event, so the running operation is never touched; the exact same-ID
retry stays idempotent, and `complete`/`rejected`/`rolled_back` release the specialist for
a new operation (`activeReturnConflict` in `store.js`).

At most 7 notes per return (`MAX_RETURN_NOTES`, `model.js`).

## Private vs portable evidence

- Private, per operation under `.agents/_meta/area-returns/` (`store.js`): the manifest
  `<id>.json` (schema 1 plan, both parties' identities, `plan_sha256`, `created_at`), the
  parent decision receipt `<id>.decision.json`, and the phase journal
  `<id>.journal.jsonl`. All mutation runs under the GLOBAL mutex
  `_meta/locks/_area-return.mutex` via `withMutexAt` (`withReturnMutex`); every leaf is
  `lstat`'ed before it is read, so no symlink is ever followed.
- Portable, on the parent: the owner map `<parent>/notes/area-handoffs/<id>.md`
  (`ownerMapBytes`, `model.js`), starting with the marker
  `<!-- area-return:<id>:<plan_sha256> -->`, then `# Area owner: <topic>`,
  `Owner: [...](agent:<parent>)`, `Former specialist: [...](agent:<specialist>)`, and
  `Returned notes:` rows `- <encoded-path> <sha256>`. `parseReturnMap` decodes it without
  ever throwing (null = not a map, `{invalid:true}` = damaged).
- The returned notes are copied CREATE-ONLY to the parent's `notes/`; the specialist
  originals are never deleted or changed. Publication (`writeExclusive` /
  `publishReturnJson`) writes a unique temp and hard-links it into a proven-absent path.

## State machine

`stateOf` (`store.js`) derives status from journal rows plus the decision receipt:
`awaiting_approval` → `accepted` → `in_progress` → `complete`, with `rejected`,
`rolling_back`, `rolled_back` branches. The per-note `copy_note` rows are a real
intent→done pair around each write; every other journal row is a single `done` marker
appended at its phase boundary and guarded against duplicates: `copy_intent`, `copied`,
`map_intent`, `map_done`, `retire_intent` (with the adopted identity id), `retired`,
`complete`, `rolled_back`, and one `rollback_*` row per reversed action.

## Blockers, conflicts and resolutions

The read-only scanner (`scan.js`, `scanReturn`) NEVER writes — no lock, journal, directory
or `.mutex`. Error-severity findings are hard blockers that refuse request/accept/resume
with exit 4: `specialist_missing`, `parent_missing`, `not_direct_parent`, `unsafe_path`,
`note_missing`, `note_changed`, `note_conflict`, `duplicate_destination`, `active_tasks`,
`unassigned_children`, `open_handoff_operation`, `active_run`, `active_lock`,
`pending_request`, plus drift findings on re-scan (`rescanReturnPlan` in `scan.js`):
`source_changed` (a selected source note's sha256 changed since the request) and identity
changes reported as `specialist_missing`/`parent_missing`. Map drift on apply is
`map_conflict`. Resolutions: `--resolve <path>=skip` (note dropped from the return,
`destination: null` in the plan) or `--resolve <path>=<new-path>` (rename destination);
`--on-conflict skip` auto-skips notes that differ at the parent. Duplicate destinations
are refused (`duplicate_destination`). Copies and the map are create-only: an occupied
destination with different bytes refuses (`note_conflict`), identical bytes are adoptable
progress, and foreign bytes are always preserved.

Findings describing the requester's OWN work — `active_tasks`, `active_run`, `active_lock`
(`requestBlockers`/`SELF_WORK_FINDING_CODES` in `scan.js`) — never block `request`
fixation: the specialist calls from inside its own live session. They stay visible on the
pending request (schema-1 result and document, machine outcome, and a
`Findings (block accept/resume until cleared):` text block) and remain hard blockers for
`accept`/`resume` (`rescanReturnPlan`) and for the retirement write itself, which re-checks
the locks. `preview` keeps treating them as strict blockers.

## Crash safety, resume, rollback

Each write is bracketed by durable journal rows — a real intent→done pair for the
per-note copies, a single guarded `done` marker for every phase boundary and every
reversed action; resume
(`resumeReturn` → `applyPlanLocked`) reconciles the journal against the filesystem step by
step and never rewrites bytes it does not own — a previously copied note is verified by
hash, not rewritten, and a mismatch is a byte-conflict refusal. Retirement and unretirement run through the shared durable primitive
`retireCell`/`unretireCell` (`lib/lifecycle/session-lifecycle/cell-retire.js`, also used by
the `retire` command): the node lifecycle mutex is taken first, a live parent birth
refuses, every open session lock is held for the whole write, the portable profile changes
first, the passport gains `state` plus `node_id`/`competencies`/`boundaries` (the portable profile may be `node.json` or `agent.ktav`; both for one address report `conflicting`), a
passport-update failure rolls the profile back and refuses `area_return_conflict`
(`specialist_missing`, honest `work_started`/`partial`), and the cell commit follows. Failures are typed with honest `work_started`/`partial`, and the refusal
detail names the observed stage: a profile-stage failure (`profile`) was refused before the passport
changed, a passport failure restores the profile (`passport`), an unverified rollback is
reported as such, and a commit-stage failure (`commit`) happened after the passport was
updated and is completed by the next resume; a cell-mutex timeout anywhere is
`area_return_locked`, and a lock-layer refusal is `area_return_blockers_present`
(`active_lock`). A
half-retired crash (passport `retired`, profile `active` — or the reverse) is finished on
resume. Rollback (`rollbackReturn`)
reverses only an UNCOMPLETED apply: after a byte-exact preflight (every reverse target
must still hash to the plan's sha256, the map must be byte-identical, the specialist
identity must still match) it unretires the specialist through the shared primitive
(locked and committed like retirement), deletes the map and the returned notes this
operation itself created, commits the parent, and journals `rolled_back` (a
`rollback_intent` row is written once, so a crash retry never duplicates it). Rollback
refusals report `work_started`/`partial` honestly: when the interrupted apply already
mutated durable bytes (`priorStarted`), a preflight or mid-rollback refusal reports both
true. A `complete` operation
refuses rollback (`area_return_completed_refused`); `awaiting_approval`/`rejected` refuse
both resume and rollback (`area_return_not_accepted`); a `rolled_back` operation refuses
resume (`area_return_already_resolved`). Retirement done OUTSIDE the operation is never
reverted.

The retired former owner keeps its memory and history — retirement changes state only,
nothing is deleted. Every portable result is committed through the cell commit policy (`commitCell`) BEFORE
its done journal row: the parent commits `area return: <id> returned notes` and
`area return: <id> owner map`; retirement commits the specialist with the same message
the `retire` command uses (`retire: mark cell retired`); rollback commits the parent
removals and the unretired specialist with `area return: <id> rollback`. A crash before a
commit is repaired by resume — the commit attempt runs again even when the files already
sit uncommitted on disk (an empty diff stays a no-op). `commitCell` stays loud-non-fatal
exactly as for `area handoff`: `off` skips, `task` defers with a one-time note, and a
reported `failed`/`empty` result never blocks the journal — the files stay on disk for
the owner or a later cell commit, and the next resume re-attempts the missing commit. A
cell/commit-mutex timeout refuses `area_return_locked` (`work_started`/`partial` reflect
this invocation's durable work — the global return mutex always refuses with `false`, the
move-apply convention), and any other hard refusal from the git layer becomes a typed
conflict: `area_return_conflict` with an `operation_conflict` finding for the parent
commit, `specialist_missing`/`active_lock` findings for the specialist write or commit,
each completed by the next resume/accept. Under `cell_commits: current` a clean Git clone therefore keeps the
returned notes, the map and the retired passport/profile fields that live in the cells;
under `task` the whole-cell commits are deferred to the next task close or the owner's
manual commit, and under `off` nothing is committed. `_meta/area-returns/` is
engine-private and never committed; its absence in a clone is informational, never
corruption.

## Diagnostics integration

`diagnose.js` (`scanReturnEvidence`) is consumed by `area handoff diagnose`: it checks
that each portable return map's recorded notes exist under the parent with the recorded
sha256 (`return_notes_missing`, warn), that completed private state has a surviving map
(`return_map_missing`, warn) and non-terminal state (`return_incomplete`, warn), reports
absent private state as informational (`private_state_absent`, reused), and treats unsafe
or invalid maps as `unsafe_path`. A valid map proves the `parent × specialist` pair
returned, which suppresses the handoff finding `owner_specialist_missing` for that pair.

## Contracts

- Text: one summary/line per action; refusals print exactly one line
  `Refused: <reason_code> (<code...>) — work_started: <bool>. Next: <action>.`. A pending request in text mode additionally prints `Findings (block accept/resume until cleared):` and one line per finding when such findings exist.
- Schema 1 (`--json`, accepted for EVERY action): preview
  `{ schema, scope, specialist, parent, notes, findings }` (exit 0, or 4 with the same
  document when blockers exist); state actions
  `{ schema, operation_id, status, progress, specialist, parent, notes, created?,
  applied?, reversed?, findings? }` (a pending request carries `findings` when its own
  live session lock/briefs/runs were surfaced as visible non-blocking findings); a pending request exits 5 AND still writes its document;
  typed refusals exit 4 with `{ schema, scope, refusal, findings, operation_id? }`.
  See `skills/agent/references/json-output.md`.
- Schema 2 (`--output-format json-v2`): machine outcomes
  `area_return_preview_ok`/`area_return_preview_blockers_present`,
  `area_return_requested`, `area_return_status`, `area_return_status_ok`,
  `area_return_complete`, `area_return_rejected`, `area_return_resumed`,
  `area_return_rolled_back`, and the exit-4 refusal codes
  (`area_return_request_blockers_present`, `area_return_blockers_present`,
  `area_return_conflict`, `area_return_operation_conflict`,
  `area_return_decision_conflict`, `area_return_unknown_operation`,
  `area_return_not_accepted`, `area_return_already_resolved`,
  `area_return_completed_refused`, `area_return_locked`);
  `area_return_conflict` also covers specialist write/commit failures (finding
  `specialist_missing`, the observed stage in `detail`) and refused parent commits
  (`operation_conflict`), `area_return_blockers_present` with `active_lock` covers busy
  cell state and lock-layer refusals, and `area_return_locked` covers the return mutex and
  any cell/commit-mutex timeout — all with honest `work_started`/`partial`; the projection
  (`lib/foundation/backend-call/result-projections.js`) passes only safe addresses,
  validated operation IDs and digests.
- Events: kind `area_return` with bounded fields `operation_id`, `specialist`, `parent`,
  `status` (`lib/events/schema.js`), emitted at requested/copied/map_published/retired/
  accepted/rejected/complete/rolled_back.

## Module map

The whole feature lives in `lib/area-return/` — exactly 7 files (`model.js` pure
validation/plan/map bytes, `store.js` private service, `scan.js` read-only scanner,
`outcome.js` envelope, `apply.js` lifecycle, `commands.js` grammar, `diagnose.js`
evidence scan). The folder exists as its own directory because the structure checker caps
directories at 7 entries: the lifecycle modules could not be added to an existing
`lib/lifecycle/area/` without breaking that gate. Retirement/unretirement is NOT duplicated here: the shared primitive lives in `lib/lifecycle/session-lifecycle/cell-retire.js` next to the `retire` command (which keeps its own command shell in `retire.js`), and the parent commits go through `commitCell` in `lib/foundation/git.js` like every other cell commit.

## Tests

`dev/test/area-return/`: `fixtures.js` (in-process harness, `locks`/`cellRetire` module handles, shared path/journal helpers plus `areaEvents`),
`return-model-scan.test.js` (model validation, hash, links, owner-map round trip,
`readReturnIdentity` variants, scan note conflicts/preview text-JSON/read-only),
`return-blockers.test.js` (active tasks, unassigned children, handoffs, runs, locks, boundaries, profile-absent identity acceptance, and the one-unfinished-operation rule: a second ID refuses request and fresh accept with `operation_conflict` while the first runs, the same-ID retry stays idempotent, a terminal first operation releases the specialist), `return-lifecycle.test.js`
(request/status/reject/accept, own-work findings that do not block the request but block
accept until cleared, conflicts, resolutions, specialist search, diagnose suppression), `return-resume.test.js` (resume reconciliation, copy/map/retire crash
branches, request retry/idempotency variants, the global-mutex timeout, and the `9e`
refusal envelope over a real request blocker), `return-rollback.test.js`
(full/partial rollback, idempotent rollback, preflight conflicts with honest work flags,
CLI refusals, cell commits on accept/retry/rollback with commit-state proofs, and the
shared retirement primitive: passport fields, born-identity adoption, busy session locks,
passport-failure profile restoration for retire and unretire), `return-diagnostics.test.js` (diagnose evidence codes via
`scanReturnEvidence` and the `views/cold/diagnose.js` return branches, clean clone
absence, suppression, `store.js` journal edge cases), lifecycle refusal typing (lifecycle
mutex, birth in flight, profile/passport/commit failure stages, refused parent commits)
and the scripted-`gitCell` `cell_commits: current` wiring; a real-process clone test
(`dev/test/e2e/cli-v2/area-return-clone.test.js`) runs the actual CLI against a real git
repository and proves a clean clone keeps the returned notes, the owner map and the
retired portable profile (`node.json` or, on a format-7 tree, `agent.ktav`; both kinds are readable and both present refuses). The json-v2 result projections
live in the shared projection layer
(`lib/foundation/backend-call/result-projections.js`, `returnMachineResult`); their
suite is `dev/test/unit/installer/return-projections.test.js` (alongside the existing
`diagnose-projections.test.js`): projection allowlists for return findings/notes/state,
`projectReturnFinding`, `projectReturnNotes`, `projectResult`/`machineResult`
area-return branches, json-v2 `idsFor`/envelope scenarios. Route coverage for area
return lives in `dev/test/unit/entry/dispatch.test.js`, with updated event/flag/coverage
expectations in `events-cursor.test.js`, `area-rules.test.js` and `json-output.test.js`.

## Verification

Static-contract only: no commands, tests, builds or checks were run for the documentation
change. Verification remains the CI-only matrix (`npm run test:coverage`, `check:tests`,
`check:embedded`, `check:structure`, `check:artifacts`).
