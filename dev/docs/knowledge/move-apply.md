# Move apply / rollback (`move apply`, `move rollback`, #46)

`move apply <src-address> [new-parent-address] [--json]` applies the plan a `move preview`
(#45, unchanged) computed; `move apply --resume` continues an interrupted apply run (both
spellings are accepted: `move apply --resume <src-address> [new-parent-address] [--json]` —
parseArgs hands a bare switch the next token as its value — and the trailing-switch form
`move apply <src-address> [new-parent-address] --resume`); `move rollback <src-address>
[--json]` reverses an UNCOMPLETED apply run (`move rollback` ships with #46; the standalone
AREA rollback feature is #47 — a COMPLETED move is never rolled back here). `target` is the
NEW PARENT, exactly as in preview; with no target the source becomes a root. There is no
model call, no daemon, no wake, no interactive prompt and no plan-file parsing: apply
re-verifies and mutates in one explicit owner command.

## Contract

- OWNER-ONLY like preview: an agent caller (AGENT_TREE_CALLER or a cwd inside a cell) is
  refused with exit 1 BEFORE any tree read; `reachOf` returns null for `move`.
- Flags are verb-scoped (`COMMAND_FLAGS.move = { preview: ['json'], apply: ['json',
  'resume'], rollback: ['json'] }`): `--resume` is a first-class flag of `move apply` ONLY,
  and `validateCommandFlags` refuses it on `move preview`/`move rollback` with the generic
  unknown-flag refusal (`Unknown flag "--resume" for "move <verb>"`) — there is no
  consumption-point special case. Bare `move` is refused exit 1 with `Unknown subcommand
  "(missing)" for "move". Allowed: move preview, move apply, move rollback.` Usage refusals
  exit 1; the usage lines state that apply/rollback DO change the tree.
- Freshness: apply re-runs the ENTIRE preview scan in-process (`movePreviewScan`, shared
  verbatim with the read-only command — preview's output and machine contract are untouched).
  On a FRESH apply ANY error-severity finding refuses with exit 4, `move_apply_blockers_present`,
  `work_started: false`: source/target existence, target-inside-subtree, address collisions,
  child/depth limits, open handoff operations, active/lost detached runs, active or suspect
  locks, pending requests, unsafe paths, and missing or conflicting node identities. On
  `--resume` the scan runs FIRST for blocker detection, but findings that only exist because
  the half-moved state is mid-flight are reconciled against THIS run's plan (the
  `reconcilableWith` predicate, §Interrupted runs below) instead of refusing; any blocker
  OUTSIDE that strict allowlist still refuses. Warn/info findings do not block; they are
  echoed into the report and the plan's `warnings` list — except the info-severity
  `rollback_plan` note the scan always pushes, which is apply machinery rather than an
  observed condition of the tree and never enters `warnings`.
- Concurrency: the whole mutation phase (plan write included) runs under the tree's own mutex
  machinery (`withMutexAt`, locks-core/mutex.js — the same primitive births and passport
  rewrites use) on ONE fixed move-scoped path `_meta/locks/_move.mutex` (a `.mutex` file:
  invisible to `lockEntries`, which reads only `*.json`, so it can never collide with a
  session lock). A parallel apply of the same — or any — subtree serializes on the same file
  and fails closed: a holder that will not clear produces `MutexTimeoutError`, refused as
  exit 4 `move_apply_locked` (honestly `work_started: false` — nothing was written under an
  unacquired mutex). A foreign lock is never deleted or stolen: withMutexAt reclaims
  only a PROVEN corpse (unparseable, or past-ceiling with a dead owner token) through
  `claimReclaimedPath`, the same rule every other mutex in the tree uses. No legacy
  `lock.json` is ever unlinked; the run-conflict scan re-runs INSIDE the mutex on freshly
  re-listed runs (`listRuns` re-reads every plan.json from disk), so an apply that raced
  past the read-only check is still refused before touching anything.

## Plan validation and the runs listing (no silent skips)

`validatePlan(plan)` proves the FULL plan shape before anything trusts it: `schema: 1`, a
safe `src`, an optional safe string `target`, a REQUIRED non-empty string `new_root` that
must equal the exact re-stitch geometry (`target ? '<target>/<src leaf>' : '<src leaf>'`),
and a non-empty `moves` array whose rows each carry a VALID UUID `id` (no-op rows included
— `OP` pattern), safe `old`/`new` within the src subtree, `new` equal to `new_root` + the
old suffix EXACTLY on non-no-op rows, and a structurally COMPLETE `was` snapshot
(`was.address` a string — the identity proof additionally requires it to equal `old` —
`parent` present-and-null-or-string, `contacts` present-and-null-or-array, `sessions` a
plain object); `old_parent` / `old_parent_children_removed` are allowed ONLY on the src
row, when present and non-null equal to the src parent and the src leaf (null allowed).
`cross_before` entries are shape-checked per field (safe `address`,
null-or-string `parent`, null-or-array `children`/`contacts`), and
`target_children_before` must be an array or null. `readPlan` returns null for ANY
structurally invalid, unreadable, substituted or absent plan.json; `listRuns` separately
requires every plan's `move_run_id` to equal its run DIRECTORY name (mismatch → null).

`listRuns` is refusal-disciplined, never skip-happy: the runs ROOT is probed with the
ENOENT-only `lstatStrict` (ENOENT → `[]`, the only legitimate absence; ANY other lstat
error → null), the root must be a plain
directory, every entry must be provably inert (a REGULAR FILE — the only skippable stray)
or a plain directory with a usable plan; a symlink/junction entry, a vanished entry, an
unreadable stat, a non-dir non-file entry, or an absent/corrupt/invalid plan is an
AMBIGUOUS state → `listRuns` returns null and EVERY caller refuses as exit 4
`move_apply_conflict` (`work_started: false`) — never a silent skip, never a new
overlapping move; every run's `plan.move_run_id` must equal its directory name or the
listing is ambiguous (null) too.

Proofs BEFORE footprint: every per-row identity proof (above) runs BEFORE
`_meta/moves/<id>/` is created or plan.json is written — a failed proof leaves NO run
directory at all (zero service-dir footprint). No-op rows are identity-proven at old like
every row, then journal `move_cell`/`move_meta` as bare idempotent `done`s (no intent,
nothing renamed, nothing disabled).

## Identity: the dual-hierarchy resolver (`verifyRowIdentity`)

Before the first rename of an apply/resume, and before ANY rollback write, EVERY plan row
is proven by `verifyRowIdentity(row, journalRows)` (move-apply-out.js), valid at EVERY
interruption point. The cell dir and the `_meta` dir are located INDEPENDENTLY (exactly
one of old/new may exist per dir; both-absent and both-present are collisions/drift):

| interruption point            | cell | _meta |
|-------------------------------|------|-------|
| before the first rename       | old  | old   |
| between `move_cell`/`move_meta` | new | old   |
| after `move_meta` / partial restitch / cross / session / old-parent work | new | new |

### Rename claims (renameClaim) and re-rollback completion

The geometry-vs-journal truth table is DIRECTIONAL per step (`renameClaim`): forward
`move_cell`/`move_meta` claim NEW via `done`, or a bare `intent` ONLY when the fs confirms
the rename landed (intent + fs-proof; an `intent` at OLD is the pre-mutation state); a
`done` against OLD geometry is drift. NO journal row is NEUTRAL: the ACTUAL verified
geometry wins (claim = located old/new, UUIDs still proven there) — unrecorded renames
never block rollback/resume. Mirrored `rollback_*` steps claim OLD under the same discipline
and WIN, so re-rollback proceeds from ACTUAL geometry: after a first rollback crashed
between the reverse renames (or after both, before `rolled_back`), a second rollback records
`rollback_move_meta`/`rollback_move_cell` `done` (`already_reversed`, never re-executed) and
`rollback_restitch` `done` (`already_original`); descendants inherit the source's claim; `rolled_back` closes.

Resume over a BEGUN rollback is refused: any `rollback_*` intent/done line without
`rolled_back` makes a forward `--resume` refuse as `move_apply_conflict` with detail
`a rollback is in progress on this run`, zero writes; a FRESH apply over an unfinished
matching run refuses `move_apply_interrupted` once the fresh scan has no blockers
(otherwise the blocker refusal wins first — never runs over it).

(no-op rows skip geometry — same paths.) The portable UUID is then read from node.json at
the cell's ACTUAL location and from the passport at the `_meta`'s ACTUAL location; a
missing id on EITHER side, an id disagreement between the two, an id ≠ the plan row id
(foreign substitution), a geometry-vs-journal drift, or an incomplete `was` snapshot is a
conflict refusal — never "no evidence = fine". This is the pre-rename REVERSIBILITY
PROOF: an irreversible or unidentifiable state refuses BEFORE the first rename, with
`work_started: false` and the tree, plan and journal byte-identical.

## Two-rename geometry (#46 rework)

A directory rename moves the whole subtree, so the mutation phase performs EXACTLY TWO
renames total — the source row's cell directory (`move_cell`) and its `_meta` passport
directory (`move_meta`), both on the root row only. Every descendant row of the plan moves
WITH the root; per-row renames of descendants would collide with the already-moved geometry
(after the root rename a child's `old` path is gone while its `new` path already exists — a
false `both` conflict). The per-row work is ONLY re-stitching. A no-op row (the new parent
is already the current one) journals both rename steps as trivially done and runs only the
restitch. Rollback correspondingly restores ONLY the root pair — one rename brings the whole
subtree back; the old root's descendants never need to pre-exist.

## local.ktav address sections travel with the move (§4)

A format-7 tree keeps per-address private settings in `_meta/local.ktav`; a section is any
non-tree top-level key (an address). Sections of moved addresses move WITH the subtree:

- Fresh plans snapshot each moved address's section into the row (`local_section`, omitted
  when absent) and refuse BEFORE the run directory exists when a section ALREADY sits at a
  destination (`local.ktav already has a section for <new>; refusing to move <old> over it`)
  — a stale destination section is never applied to a moved node. Snapshot equality is a
  deep canonical JSON comparison (object keys sorted recursively).
- Forward apply re-verifies every moved row against a FRESH layer read BEFORE any write
  (`none`/`pending`/`landed`/`conflict` verdicts vs the row snapshot) and refuses
  `move_apply_conflict`, `work_started: false`, pre-write, on any conflict — this also
  catches a destination section that changed after a crash. The transfer runs ONCE, after
  the two root renames and BEFORE any restitch/`updateMeta` (restitch sees the moved
  overlay; migrated passports stay stripped), journaled `move_local` intent/done per moved
  address with a section; on resume a landed section is confirmed idempotently
  (`already_moved`). A tree without `_meta/local.ktav` produces zero extra journal lines.
- The transfer itself is ONE atomic file write under the tree-wide config mutex
  (`withConfigMutex`, acquired by the transfer helper itself — taken AFTER the move mutex,
  never nested inside another config mutex; no `updateMeta`/`writeMeta`/`readMeta` inside
  it): the destination section is added and the source removed in the same ktav edit chain
  (`setKtavValue` → `removeKtavValue` → validated atomic `writeKtavFile`), so tree-level
  keys and comments elsewhere are preserved and a crash cannot leave both halves.
- Rollback moves the CURRENT destination section back (fresh edits made at the new address
  are preserved, never compared against the stale snapshot), journaled
  `rollback_move_local` after both reverse renames and before `rolled_back`. Conflicts
  refuse pre-write (`work_started: false`, journal/plan/fs byte-identical): a section at
  BOTH old and new, or a lost original (the plan row had a section but both sides are now
  empty); a section still at old needs nothing (`none`, fresh edits there stay).

## Run directory: `_meta/moves/<move-run-id>/`

`move-run-id` is a fresh UUID per apply attempt.

- `plan.json` — written ONCE, before the first mutation, via `writeJsonAtomic` (temp +
  rename): `{ schema: 1, move_run_id, src, target, new_root, started_at, moves: [{ id, old,
  new, was: { address, parent, contacts, sessions }, local_section?, old_parent?,
  old_parent_children_removed?
  }], cross_before, target_children_before, warnings }`. The per-field `was` snapshots are
  read read-only at verify time so rollback can restore the re-stitched fields (`address`,
  `parent`, per-entry `contacts`) and REOPEN exactly the sessions this run closed (`sessions`
  maps every OPEN session name of the row to `'open'`; a no-op row: empty) without ever
  inventing them — there is NO `was.children` (children[] holds SHORT names, which survive
  the move unchanged except for the one removal below). A moved row whose address had a
  private `_meta/local.ktav` section additionally carries `local_section`, the canonical
  snapshot of that section (omitted entirely when the address had none; `validatePlan`
  accepts its absence and, when present, requires a plain non-array object; the public
  moves projection never includes it). The SOURCE row additionally carries
  `old_parent` (its previous parent address, only for a real move with an old parent) and
  `old_parent_children_removed` (the SHORT name apply removes from that parent's
  `children[]` — the exact name rollback re-inserts; absent for root moves and no-ops).
  `cross_before` is the per-passport `{ address, parent, children, contacts }` snapshot
  (children[] full-address rows and `contacts[].address` values as seen BEFORE the cross
  pass) of every OUTSIDE passport the cross-boundary pass will touch. `new_root` is the
  landed root's address — the filesystem proof `reconcilableWith` checks.
- `journal.jsonl` — append-only (`appendFileSync`), one JSON line per step event:
  `{ at, step, status: 'intent'|'done'|'failed', address?, path?, ref?/operation_id?/session?, category?, note? }`.
  `intent` is appended BEFORE each mutation, `done` AFTER it; a failed step appends `failed`
  with an error `category` (`unsafe_path` for a write target that became a symlink/junction
  mid-run, `missing_source` for ENOENT, `destination_exists` for EEXIST/EPERM,
  `identity_mismatch` on a failed identity re-verification, `io_error` otherwise). Forward
  steps in order: `begin` (src row only), `move_cell` + `move_meta` (the two root renames,
  src row only), `move_local` per moved address that had a section (intent/done, AFTER the
  root renames and BEFORE the first `restitch`), `restitch` per row, `session_invalidate` per moved OPEN session (`ref` =
  the session name), `old_parent_children` (the short-name removal from the old parent),
  `cross_parent` / `cross_child` / `cross_contact` per OUTSIDE passport touched,
  `evidence_note` for never-rewritten evidence, and a final `complete` closing the run.
  One RESERVED NON-EVENT line exists: `{ at, step: 'torn_tail', status: 'skipped' }` —
  written by the journal's tail repair, skipped by `readJournal`, never a recorded step.
  Rollback steps: `rollback_cross`, `rollback_restitch` per row (reverse plan order;
  reopens this run's closed sessions inside the same step), `rollback_old_parent_children`
  (the short name re-inserted), `rollback_move_meta` + `rollback_move_cell` (the root
  rename pair back, src row only), `rollback_move_local` per moved address whose section
  must return (after both reverse renames, before `rolled_back`), then `rolled_back`. An `identity` step with status
  `failed` (category `identity_mismatch`) is journalled when a row's portable UUID
  re-verification fails. Journal/plan READING is hardened: the run dir and the journal leaf
  are lstat-proven before every append (a substituted journal — symlink or any non-file —
  refuses, never appends through), `readJournal` lstats the leaf before reading: ENOENT is
  the ONLY legitimate absence (zero progress); any other lstat or read error, a symlinked
  or non-file journal, and an undecodable NON-trailing line refuse through the caller's
  typed conflict path — recorded progress is never silently zeroed. A torn TRAILING
  fragment (a crash mid-append, no trailing newline) is REPAIRED IN PLACE before the next
  append — truncated at its last complete line plus one parseable `torn_tail`/`skipped`
  non-event line — so the boundary stays a skippable tail and never becomes an interior
  undecodable line. EVERY journal WRITE failure in every phase (apply, resume, rollback,
  idempotent confirmations, markers) is a typed `move_apply_conflict` with detail
  `journal append refused (<category>)` — categories only, never raw paths, never a raw
  throw. `readPlan` applies the same leaf safety to plan.json plus the FULL-shape
  `validatePlan` proof (above): a structurally invalid plan is never trusted.

## Execution

First, INSIDE the move mutex, the authoritative re-verification: a FRESH full
`movePreviewScan` re-run under `withMutexAt` BEFORE any write, the blockers verdict, the
plan match and the run-conflict re-check on freshly re-listed runs. ANY drift refuses before
the first rename. The pre-mutex scan in `cmdMoveApply` stays only as a cheap diagnostics
pass. The verification always sees THIS run's own progress: every journal append of the
current run is mirrored into an in-memory live claim list (`rowsNow`, journal rows +
`live`), so the identity/geometry checks after the renames judge the actual state and
never conflict with the run's own just-performed mutations (a crash discards the mirror;
resume/rollback re-read the journal from disk). Then, per row in inventory order: the root
row's two renames (skipped when already landed), then `restitch`. Re-stitching rewrites
ONLY current-address fields of that node's own CURRENT passport, through `updateMeta`
(the same passport writer and cell mutex every
mutating command uses): the row's `address` field itself (the schema birth writes it),
`parent` old full address -> new (for the source under a new parent: the new parent itself;
for a root move the `parent` field is removed); for the source row the new parent's
`children[]` gains the source's SHORT leaf name; contacts entries
pointing INSIDE the subtree are re-stitched to the new address — contacts pointing outside
keep their address. `children[]` short names are never rewritten.

After every row's restitch, the OLD parent's stale `children[]` entry (`old_parent_children`
step) is REMOVED: the moved leaf's SHORT name would keep resolving expansion
`oldParent/<leaf>` — no longer the moved node — forever. Exactly that one name is removed
(the plan snapshot `old_parent_children_removed` records it; rollback re-inserts exactly it,
never a whole-array restore). A ROOT move has no old parent and skips; a no-op skips
entirely; a resume whose entry is already absent journals done idempotently; a name present
but never snapshot-recorded (a foreign addition made after verification) is journalled as an
`evidence_note` and NEVER removed blind — and so is a foreign RE-addition of the removed name
between apply and resume (the journal already carries this run's removal `done`): only this
run's own unfinished removal (snapshot + no done line) is ever completed on resume.

The PRE-WRITE identity proof is the initial all-row check: BEFORE the run directory or
plan.json is created (fresh apply) or before ANY write (resume/rollback), every plan row
is proven by `verifyRowIdentity` at its ACTUAL cell/_meta addresses. A mismatch — a
missing/disagreeing/substituted UUID, geometry-vs-journal drift, or an incomplete `was` —
refuses as exit 4 `move_apply_conflict` with `work_started: false, partial: false`, ids
`{ address, move_run_id }`, `detail` = the problem string, the target/moves/findings
observation, and ZERO writes (journal byte-identical; no `identity` journal line). The
per-row `assertIdentity` re-proof before a restitch (and the rollback identity re-checks)
is the mid-run defense: if it fires after a step already mutated, it refuses with
`work_started: true, partial: true` and journals an `identity` `failed` step (category
`identity_mismatch`). `work_started` is HONEST on every mid-run conflict: a single
`anyMutation` counter is set by every SUCCESSFUL mutation of the run (and a recorded done
journal line counts for owned cross-field drift), so a refusal that fires after real
renames or re-stitches reports `work_started: true, partial: true` even when the conflict
itself wrote nothing (an owned cross-field drift, a journal-corruption refusal after
landed renames), and a pre-rename refusal reports `false`.

Cross-boundary reconciliation runs AFTER all rows moved: every passport OUTSIDE the moved
subtree whose `parent` still names a moved old address is rewritten to the new address
(`cross_parent`), and every nonstandard FULL-address `children[]` row naming a moved old
address is rewritten (`cross_child`, one journal step per rewritten entry). OWNERSHIP is
cross-passport-field-level: a passport this run touches ONLY via contacts has NO owned
parent field — an unrelated/foreign parent value on it is never blocked, never rewritten
and never even an evidence-note conflict; the contact work proceeds (the same discipline
covers children: only fields owned by the snapshot are judged). Each rewritten
outside passport is journalled `intent`/`done`, and plan.json carries its `cross_before`
snapshot for the rollback restore. An outside full-address row that ALREADY points at a
moved NEW address is this run's own rewrite ONLY when its snapshot recorded the old address
in that passport's `children[]` (a resume's idempotent re-scan: journalled `done`, nothing
rewritten); any other such row is a PRE-EXISTING link to the new address and is journalled
as an `evidence_note` observation — never a `cross_child` done step, so rollback's restore
never maps it back to the old address. Short names are NEVER rewritten — not even when a short
name happens to equal a moved root address. An outside entry whose EXPANSION names a moved
old address (the previous parent's stale row) has no address string to rewrite and is
recorded as evidence instead; nothing OUTSIDE is ever rewritten blind. (The ONE removal in
the whole run is the old parent's short-name entry — the `old_parent_children` step above.)

Cross-pass OWNERSHIP and verdict semantics: the pass touches ONLY passports whose CURRENT
value is exactly a moved OLD address of this run (the `parent` field, a FULL-address
`children[]` row, or a `contacts[].address` entry) — an unrelated parent, child row or
contact is not this operation's concern and is skipped SILENTLY (no journal line, no
conflict, never a null write). Each touched field gets a per-field verdict
(`crossVerdict`): still stale (carrying the moved old address) → the rewrite runs;
OWNED (the plan's `cross_before` snapshot proves this run owned the field's pre-move
value) AND already at the planned new address → an idempotent journal confirmation only,
NEVER a re-mutation (resume's confirm-not-rewrite recovery of the done line; the
confirmation reuses the ORIGINAL step's name, address and ref — `stepDone` guards the
re-append, so there is at most ONE done row per step/ref and never a duplicate done row);
owned but carrying NEITHER the old nor the new value → a foreign substitution, refused as
`move_apply_conflict` WITHOUT rewrite (an owned drift AFTER real renames, or over a
recorded done journal line, reports `work_started: true, partial: true` via `anyMutation`
or `stepDone`, with the journal byte-identical);
ownership unproven → a pre-existing or coincidental
link (even one pointing at a moved NEW address) — an `evidence_note` observation only, the
value never rewritten. An outside passport this run never
touched carries no cross step and no snapshot and is never journalled for. Ownership is
per FIELD, and the rollback mirror judges each field against its OWN snapshot pair: a
snapshot holding BOTH the old and the new link value cannot be disambiguated from the
current state and refuses BEFORE any mutation (never collapsed into the old address); a
snapshot with ONLY the new value was never rewritten by this run — the link is preserved
through rollback and side-added entries survive untouched; a parent field is restored only
when THIS run actually rewrote it (a recorded `cross_parent` step) — an unjournaled parent
edit is left alone, never confiscated; a journaled parent field with a foreign value
refuses.

Sessions: every OPEN session entry of each ACTUALLY-moved row is marked TERMINALLY closed
through `updateMeta` (`session_invalidate` step, one per session): `state: 'closed'` plus
additive evidence — `moved_from_state: 'open'` and `state_reason: 'moved to <new address>'`
— so an incompatible native resume/send refuses (`wake` checks the session state before and
after acquiring the lock — `lifecycle/wake/core.js:37,64`) and `session new --from` fork
refuses (`lifecycle/session-lifecycle/sessions.js:108,183`) by construction, while the
entry itself (id, backend, history) stays intact and a NEW session can still start from the
cell memory (charter.md, notes, tasks) at the new location. A no-op move disables nothing
(the empty `was.sessions` snapshot closes nothing); the restitch→`session_invalidate`
boundary is recoverable in BOTH directions WITHOUT manual repair: resume re-verifies each
session step INDIVIDUALLY (`sessionVerdict` — this run's intact marking confirms
idempotently, a still-open entry re-runs the close, any other state refuses) and rollback
reopens exactly the closed entries inside the same per-row restore step. Rollback says so
in its text output.

Cross-boundary reconciliation additionally re-stitches INCOMING contacts: every outside
passport whose `contacts[].address` points into the moved subtree is rewritten
(`cross_contact`, one journal step per rewritten entry, `ref` = the old contact address;
preview reports the same link as the `external_contact_ref` warn finding).

Every passport write — `updateMeta` and the raw renames alike — is preceded by an
lstat PROOF of the write target (`proveForWrite`/`chainPlain`: every ancestor of both
hierarchy chains is a plain directory, the leaf matches the required kind, and a symlink
that appeared mid-run is never followed): the proof throws `EUNSAFE`. Inside a step the
step journals `failed` with category `unsafe_path` and the command refuses as
`move_apply_step_failed` with `work_started: true, partial: true` (the journal records how
far the run got); an `EUNSAFE` escaping a phase outside a step is caught at the command
boundary as `move_apply_conflict` with `work_started: true, partial: true` and
`detail: 'unsafe write target: <path>'`; nothing was ever written THROUGH the link, but
earlier journalled steps may already have mutated. The report still says that historical
knowledge stays recoverable from the cell memory (charter.md, notes, tasks) at the new
location.

Historical and SIGNED evidence is NEVER rewritten: handoff manifests, `.handoff` copy
directories, area-handoff owner-map `.md` files with their signed markers, run descriptors,
dialog/history and every append-only record keep their old addresses. Each affected
operation/path is recorded as an informational `evidence_note` journal step so the owner
knows what evidence still references old addresses.

Completion: the `complete` step is appended, the mutex is released by `withMutexAt`'s own
finally (token-checked), and the outcome is emitted.

## Outcomes (schema 2)

- success: `move_apply_ok` / `move_apply_resumed_ok` / `move_apply_rolled_back`, exit 0,
  `work_started: true`, `partial: false`, `paid_stage: 'not_started'`, ids `{ address,
  move_run_id, moved|reversed }`.
- refusals before any mutation: `work_started: false`, exit 4, `paid_stage: 'not_started'`:
  `move_apply_blockers_present` (any error finding), `move_apply_locked` (mutex held/unclear),
  `move_apply_interrupted` (a FRESH apply finding an unfinished run whose plan matches —
  resume with `move apply --resume`; `--resume` never refuses its own matching unfinished
  run — that run IS the one being resumed),
  `move_apply_conflict` (a run whose plan does NOT match the current state, a pre-write
  all-row UUID identity failure, a rename destination that already exists, a foreign
  substitution anywhere (journal-vs-filesystem reconciliation, apply or rollback), an
  `EUNSAFE` escaping a phase outside a step (`detail: 'unsafe write target: <path>'`), a
  corrupted/substituted journal, a refused journal append in any phase (typed detail
  `journal append refused (<category>)` — categories only, no raw paths), or a rollback
  blocked by active state at a current address), `move_apply_already_done`
  (a matching COMPLETE run — a completed move is never re-executed),
  `move_apply_already_resolved` (`--resume` of a run whose `rolled_back` step exists —
  rollback resolved it; inspect state, do not retry), `move_rollback_no_run`,
  `move_rollback_completed_refused`, `move_rollback_already_done`. A mutation step that
  fails mid-run (including a write-proof `EUNSAFE` inside the step, journal category
  `unsafe_path`, and a mid-run `identity` failure, category `identity_mismatch`):
  `move_apply_step_failed`, exit 4, `work_started: true`, `partial: true` — honest partial
  state on every step-failed refusal; `move_apply_locked` is the pre-write locked refusal
  (`work_started: false`). Usage/ambiguity refusals exit 1.
- Every exit-4 refusal's machine outcome carries the observation the caller already saw
  (`target`, the moves map, `findings`, wherever available — a `runs === null` refusal of
  rollback carries `findings: []` only, there being no plan or scan yet) in its `extra`, and
  the json-v2 result projection
  (`result-projections.js moveRefusalResult`) re-projects exactly those fields through the
  same allowlists: every refusal — including `move_apply_already_resolved` — projects
  `{ src, move_run_id?, target?, moves?, findings }`. The `moves` map is the PUBLIC
  projection (`publicMoves`): ONLY the `id`/`old`/`new` rows survive — the plan-private
  `was` snapshots, `old_parent`/`old_parent_children_removed`, `cross_before` and
  `target_children_before` never reach ANY emitted document (schema-1 refusal, machine
  outcome or json-v2 result) in either format. Under `--json` EVERY refusal is
  emitted by the single emitter `emitOutcome` (`move/move-apply-out.js`) as EXACTLY ONE
  schema-1 document `{ schema: 1, scope, src?, refusal, target?, moves?, findings }` —
  `refusal` is the reason code; the old double document (blocker sections + a separate
  document) is gone. In TEXT mode `emitOutcome` prints one refusal line —
  `Refused: <reason> (top error findings with their tags) — work_started: <bool>. Next:
  <safe_next_action>.` — before dying; under `--output-format json-v2` the dispatcher
  suppresses console output, so stdout there stays one complete schema-2 document.
  `move rollback --json` success likewise emits EXACTLY ONE document.

## Interrupted runs

- Fresh apply finds an unfinished run whose plan matches the recomputed verification →
  refused with `move_apply_interrupted` (the machine outcome only; the text refusal is the
  outcome document itself — the owner resumes explicitly with `move apply --resume`).
- Fresh apply finds an unfinished run whose plan does NOT match → `move_apply_conflict`;
  a matching COMPLETE run → `move_apply_already_done`. Never guessed around.
- A run whose `rolled_back` step exists (rollback finished, no `complete`) is FINISHED
  history: a fresh apply starts a NEW run for the same source (fresh UUID, re-executed
  cleanly — the rolled-back run is never re-executed); `--resume` refuses such a run as
  `move_apply_already_resolved` (exit 4, `work_started: false`, ids with the run id).
  `move rollback` keeps its existing `move_rollback_already_done` refusal.
- `--resume` locates runs whose `plan.src === src`: none → usage refusal; several → refusal
  naming each run id. It re-runs the full fresh verification first. While the source is
  still in place, the fresh verification must reproduce the run's plan EXACTLY — any drift
  (addresses changed, rows added since) is refused as `move_apply_conflict` before anything
  else; a half-moved tree no longer yields the full scan map, and the run's own plan.json is
  then the moves authority. The run's plan must still match the CLI operands (target
  included) or the run is refused as `move_apply_conflict`; a run whose `complete` step
  exists is refused as `move_apply_already_done`; a run whose `rolled_back` step exists is
  refused as `move_apply_already_resolved`.
- Resume blocker reconciliation (`reconcilableWith`) is a STRICT rename-artifact allowlist,
  restricted to THIS run's own plan: ONLY `source_missing`, `node_identity_missing`,
  `node_id_conflict` or `address_collision` — ONLY at an address of this run's plan (an old
  or a new row address) — and ONLY when the filesystem PROVES this run's own landed root
  rename (the old root cell gone, the new root cell present; with the two-rename geometry
  one landed root rename is the whole subtree's proof; the plan must carry `new_root` or
  nothing is forgiven). NEVER forgivable, at old or new addresses, without exception:
  `unsafe_path`, `active_run`, `active_lock`, `open_handoff_operation`, `pending_request`,
  `child_limit_exceeded`, `depth_limit_exceeded`, `target_inside_subtree`, `target_missing`.
  A finding anywhere else, or any finding at all when the proof fails, still refuses
  (`move_apply_blockers_present`, no write).
- Per row, the journal is reconciled against the filesystem BEFORE acting through the
  directional `renameClaim` truth table (above): a landed rename counts as done even if
  only an `intent` survived; an unrecorded rename (NO journal row) is NEUTRAL — the
  verified ACTUAL geometry wins; a `done` over OLD geometry is drift. A present source AND
  destination (or neither) is a geometry collision/drift refused by the pre-write identity
  proof, never a guess. The row's passport is read at its ACTUAL located address through
  the safe reader; a blocked passport leaf (unsafe/symlink/non-file) is refused BEFORE
  any write by the initial identity proof (`move_apply_conflict`, `work_started: false`,
  `partial: false`, `detail` naming the missing portable id, journal byte-identical) —
  never a blind restitch; a torn/unparseable passport FILE stops with the hardened
  reader's `failRead` exit-1 refusal (no machine document, nothing written); the per-row
  `passportOrRefuse` call is the in-loop defensive twin (`work_started: true`, `partial:
  true`). Resume then completes the remaining rows,
  the cross-boundary pass (idempotent: already-rewritten fields no longer match old
  addresses) and the `complete` step. A `landed` skip is NOT an identity exemption: the
  initial all-row proof already verifies the row's UUID against the CURRENT node.json and
  passport before any write (a substituted node there refuses `move_apply_conflict` with
  `work_started: false`, zero writes, no identity journal line); the in-loop
  `assertIdentity` re-proof is the defensive twin that journals an `identity` `failed`
  line and refuses `partial` if it ever fires.

## Rollback

`move rollback <src-address>` reverses the COMPLETED steps of an UNCOMPLETED run. It is
invoked as `executeRollback({ runId, src })` from `cmdMoveRollback` and runs INSIDE the same
move mutex, performing ALL verification itself before the first write (`work_started` is
honestly false for every pre-write refusal): it re-lists the runs, re-reads the plan and
journal fresh (hardened reads), refuses a run the concurrent apply completed
(`move_rollback_completed_refused` — a `complete` step that appeared between the read-only
location pass and the mutex) or already reversed (`move_rollback_already_done`), re-runs the
fresh preview scan for plan-vs-tree drift (strict `reconcilableWith` allowlist — a drifted
tree refuses with data intact), and checks active detached runs and session locks at the
ACTUAL CURRENT addresses (old AND new roots of every plan row) — an active lock/run at the
post-rename address blocks the rollback.

Before ANY write of any kind, the rollback proves the UUID IDENTITY of every node it may
touch via the shared dual-hierarchy resolver (`verifyRowIdentity`, above): each row's cell
dir and `_meta` dir are located at their ACTUAL addresses (old or new, INDEPENDENTLY — a
rollback can start at ANY interruption point: pre-rename, between the renames, post-
`move_meta`, or after partial restitch/cross/session/old-parent work), the portable UUID
is read at each ACTUAL location, both ids must agree with each other and the plan row, the
geometry must match the journal's claimed progress, and the `was` snapshot must be
complete. Outside cross-affected passports are proven via passport↔node.json agreement
(at least one identity resolves; a disagreement or total absence refuses). Any mismatch
refuses as `move_apply_conflict` with `work_started: false`
— the journal, plan.json and every passport stay byte-identical. A torn/unparseable
passport file reached by the hardened safe reader stops with `failRead` exit 1 before
any machine document or write (never treated as a typed conflict or absent evidence).
Journal address strings alone are never identity evidence.

Reconciliation is per operation on the FILESYSTEM, not journal-only: a rename step follows
the directional `renameClaim` truth table (an unrecorded rename is neutral — ACTUAL
geometry wins); a restitch step counts as APPLIED when its journal carries `done` OR a bare
`intent` AND the filesystem confirms the mutation landed (the planned new values present —
intent-as-applied-with-fs-proof); snapshot values present mean already restored
(`already_original`/`already_present`, journalled done idempotently); anything else is a
FOREIGN SUBSTITUTION and refuses (`move_apply_conflict`, never a blind overwrite) —
including a journal claiming `done` over inside-subtree fs values this run never wrote, and
a landed restitch row with NO journal intent/done at all.

Order: first the cross-boundary restores (`rollback_cross`, reverse snapshot order — only
passports whose cross steps are journalled or whose fs still carries this run's rewritten
values; only fields whose current value is still this run's rewritten one are mapped back,
so a pre-existing row pointing at a moved new address or a post-failure addition survives),
then the per-row `rollback_restitch` in REVERSE plan order (only when applied: FIRST the
node's UUID IDENTITY is proven against the plan row — node.json AND the passport at the
ACTUAL current address must both match the row's stable id and agree with each other — a
mismatch refuses as `move_apply_conflict` BEFORE any restore write; then `address` and
`parent` restored from the per-field `was` snapshots — `was.parent: null` removes the field
again — contacts entries that still carry a moved NEW address mapped back, never whole old
arrays over newer data, and every session this run closed reopened to its recorded previous
state; the passport write targets the ACTUAL located address (`passportAt` from
`locationOf(metaAt(row.old), metaAt(row.new))` — `row.old` after a reverse `move_meta`
landed, `row.new` otherwise — never a fixed `row.new` assumption); a missing session entry
is a foreign substitution refused as `move_apply_conflict` (the restitch verdict sees it
before the restore), and a foreign close — different reason — FAILS the step as
`move_apply_step_failed`, never silently overwritten; for the source row under a target
the new parent's `children[]` is restored by FILTERING the source's short leaf name back
out — and ONLY when the plan's `target_children_before` snapshot is an array NOT already
containing that name (the gate proves apply's own `includes` guard actually added it; a
no-op leaf, an already-present leaf, or a missing/unusable snapshot never removes it),
never a whole-array restore — foreign sibling entries are untouched; this idempotent
filter runs BEFORE the row's passport restore (reverse of the forward order), so a crash
between the two writes leaves the passport still `landed` and a re-rollback finishes both —
then `rollback_old_parent_children` re-inserts EXACTLY the removed
short name into the old parent's `children[]` (a foreign re-addition that is present again
is never clobbered), then the ONE root rename pair back (`rollback_move_meta`, then
`rollback_move_cell` — the exact reverse of the forward cell-then-meta order; a single
rename brings the whole nested subtree back; an absent source path with the destination
present journals an idempotent `already_reversed` done; both-present journals `failed`
(`destination_exists`) and refuses `move_apply_conflict` (`work_started: true, partial:
true`); NEITHER present refuses `move_apply_conflict` with detail `both sides of the
<name> rename are gone: drifted state` (`partial: true`); both collision/drift branches
are normally pre-empted by the pre-write identity proof). Each reverse step is journalled
`intent`/`done` into the SAME journal; a failure journals `failed` with a category and
refuses as `move_apply_step_failed` (partial). A row already at its original values or
geometry needs no undo — journalled idempotently as `already_original` /
`already_reversed`; rename steps with NO journal row are neutral (ACTUAL geometry wins),
while a landed restitch with no journal intent/done is foreign substitution; a plan row
whose `was` snapshot is missing or incomplete is refused by the identity/`validatePlan`
phase BEFORE any write
(structurally invalid plans already make `listRuns` null → `move_apply_conflict` —
absence of evidence is never evidence of absence). `move rollback --json` prints exactly
one document: `{ schema: 1, scope, src, move_run_id, reversed }`.

Rollback cross restores mirror the per-field ownership discipline above: a snapshot with
BOTH the old and the new link value refuses before that snapshot is mutated (`ambiguous …
snapshot` detail); a snapshot with only the NEW value is never mapped back (the link and
any side-added entries survive); the parent field is restored only for a journaled
`cross_parent` rewrite (an unjournaled foreign parent edit is untouched; a journaled field
with a foreign or disappeared value refuses before its restore).

## Files

- `lib/views/cold/move-apply.js` — the CLI entry: owner gate, operand/usage refusals, the
  pre-mutex diagnostics scan and run matching, the mutex, and the success emissions for
  apply and rollback (apply/resume/rollback).
- `lib/views/cold/move/move-apply-out.js` — the shared module SURFACE split out of
  move-apply-run.js to keep every file under the structure limit: the outcome emitter
  (`emitOutcome` — the single emission point for every refusal in every mode) and the text
  blocker sections (`refuseBlockers`), the journal/plan/run reading (`MOVES_ROOT`,
  `MOVE_MUTEX`, `journal`, `readJournal`, `readPlan` + the FULL-shape `validatePlan`,
  `listRuns` with its ambiguity-null contract, `planMatches`,
  `reconcilableWith`, `refuseOnRunConflicts`, `stepDone`, `hasStep`, `passportOrRefuse`),
  the symlink-proof write-target proofs (`unsafeAt`, `chainPlain`, `proveForWrite`), the
  dual-hierarchy row identity resolver (`verifyRowIdentity`), and
  the pure verdict helpers (`restitchVerdict`: landed / original / conflict — the drift
  maps EXCLUDE no-op rows so an in-subtree identity contact never reads as drift;
  `sessionVerdict`; `crossVerdict`).
  move-apply-run.js re-exports the reading surface for existing importers; the import graph
  stays acyclic (out.js imports nothing from run.js or move-apply.js).
- `lib/views/cold/move/move-apply-rollback.js` — the reverse phase (`executeRollback({
  runId, src })` — it re-reads everything it needs fresh under the mutex; the caller passes
  only the run id and the source address).
- `lib/views/cold/move/move-local-sections.js` — the §4 local.ktav section transfer:
  fresh-plan snapshots (`snapshotLocalSections`), the pure per-row verdicts
  (`applyLocalAction`, `rollbackLocalAction`), the pre-write conflict checks
  (`precheckApplyLocalSections`, `precheckRollbackLocalSections`), the mutex-scoped
  atomic section move (`moveLocalSection`), and the journal-phase drivers
  (`applyLocalSectionTransfers`, `rollbackLocalSectionTransfers`).
- `lib/views/cold/move-preview.js` — the scan body extracted verbatim into the exported
  pure function `movePreviewScan(src, target)`; `cmdMovePreview` behavior, texts and machine
  contract unchanged.
- `commands/dispatch.js` — `move apply` / `move rollback` verbs; `--resume` is a verb-scoped
  entry of `COMMAND_FLAGS.move.apply` (`{ preview: ['json'], apply: ['json', 'resume'],
  rollback: ['json'] }`) and is refused on the other verbs by the generic unknown-flag
  check — no consumption-point special case.
- `lib/foundation/backend-call/json-v2.js` — `SUBCOMMANDS.move` verbs
  `['preview', 'apply', 'rollback']`.
- `lib/foundation/backend-call/result-projections.js` — apply/rollback projections
  (`moveRefusalResult`: every refusal carries `src`/`move_run_id?`/`target?`/`moves?`/
  `findings`).
- `lib/foundation/state/args.js`, `lib/foundation/state/caller.js` — flag-table comment;
  `move` stays owner-only with no reach.

## Verification

Static-contract only; no command, test, build or coverage counter was run for this change.
CI verification remains the protected matrix (`npm run test:coverage`, `check:tests`,
`check:embedded`, `check:structure`, `check:artifacts`).
